"""FastAPI Backend, Face Storage, Attendance CSV & Google Sheets Sync Server."""

from __future__ import annotations

import base64
import csv
import http.cookiejar
import json
import logging
import os
import re
import threading
import urllib.error
import urllib.request
import uuid
import webbrowser
from datetime import datetime
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# Keep OpenCV single-threaded in cloud containers so RAM stays comfortably under 200 MB
if os.environ.get("RENDER") or os.environ.get("PORT"):
    cv2.setNumThreads(1)

import cv_models

PORT = int(os.environ.get("PORT", "8002"))
HOST = os.environ.get("HOST", "0.0.0.0" if (os.environ.get("RENDER") or os.environ.get("PORT")) else "127.0.0.1")
APP_TITLE = "Sentinel ID"

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
FRONTEND_DIR = BASE_DIR / "frontend"
SCRIPT_PATH = BASE_DIR / "google_sheets_script.gs"

DEFAULT_GROUPS = ["المجموعة 1", "المجموعة 2", "المجموعة 3"]
CSV_FIELDS = [
    "person_id",
    "name",
    "code",
    "group",
    "lecture",
    "date",
    "time",
    "confidence",
    "score",
    "sheet_synced",
]


def decode_image(data: str | bytes) -> np.ndarray:
    try:
        raw = base64.b64decode(data.split(",", 1)[-1]) if isinstance(data, str) else data
    except Exception as exc:
        raise ValueError("تعذر قراءة الصورة المرسلة.") from exc
    img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("تعذر قراءة الصورة المرسلة.")
    return img


class SettingsStore:
    """Persists threshold, stillness timer, groups, active lecture, and Google Sheet URL."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.data: dict[str, Any] = {
            "threshold": cv_models.THRESHOLD,
            "hold_seconds": 4,
            "groups": list(DEFAULT_GROUPS),
            "current_group": DEFAULT_GROUPS[0],
            "current_lecture": "المحاضرة 1",
            "google_sheet_url": "",
        }
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            saved = json.loads(self.path.read_text("utf-8"))
            if isinstance(saved.get("threshold"), (int, float)):
                self.data["threshold"] = round(max(0.20, min(0.75, float(saved["threshold"]))), 3)
            if isinstance(saved.get("hold_seconds"), (int, float)):
                self.data["hold_seconds"] = max(1, min(10, int(saved["hold_seconds"])))
            if isinstance(saved.get("groups"), list) and saved["groups"]:
                clean_groups = [str(g).strip() for g in saved["groups"] if str(g).strip()]
                if clean_groups:
                    self.data["groups"] = clean_groups
            if isinstance(saved.get("current_group"), str) and saved["current_group"].strip():
                self.data["current_group"] = saved["current_group"].strip()
            if isinstance(saved.get("current_lecture"), str) and saved["current_lecture"].strip():
                self.data["current_lecture"] = saved["current_lecture"].strip()
            if isinstance(saved.get("google_sheet_url"), str):
                self.data["google_sheet_url"] = saved["google_sheet_url"].strip()
        except Exception:
            pass

    def _save(self) -> None:
        self.path.write_text(json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8")

    def get(self) -> dict[str, Any]:
        with self._lock:
            return dict(self.data)

    def update(self, **kwargs: Any) -> dict[str, Any]:
        with self._lock:
            if kwargs.get("threshold") is not None:
                self.data["threshold"] = round(max(0.20, min(0.75, float(kwargs["threshold"]))), 3)
            if kwargs.get("hold_seconds") is not None:
                self.data["hold_seconds"] = max(1, min(10, int(kwargs["hold_seconds"])))
            if kwargs.get("groups") is not None:
                clean = [str(g).strip() for g in kwargs["groups"] if str(g).strip()]
                if clean:
                    self.data["groups"] = clean
                    if self.data["current_group"] not in clean:
                        self.data["current_group"] = clean[0]
            if kwargs.get("current_group") is not None and str(kwargs["current_group"]).strip():
                self.data["current_group"] = str(kwargs["current_group"]).strip()
            if kwargs.get("current_lecture") is not None and str(kwargs["current_lecture"]).strip():
                self.data["current_lecture"] = str(kwargs["current_lecture"]).strip()
            if kwargs.get("google_sheet_url") is not None:
                self.data["google_sheet_url"] = str(kwargs["google_sheet_url"]).strip()
            self._save()
            return dict(self.data)


class GoogleSheetSync:
    """Sends attendance rows to Google Sheets via a Google Apps Script Web App URL."""

    @staticmethod
    def normalize_url(url: str) -> str:
        clean = url.strip()
        # Multi-account browser URLs like /macros/u/1/s/... fail externally; normalize to /macros/s/...
        return re.sub(r"(https?://script\.google\.com/macros)/u/\d+(/s/)", r"\1\2", clean)

    @classmethod
    def _post_json(cls, url: str, payload: dict[str, Any], timeout: int = 12) -> dict[str, Any]:
        clean_url = cls.normalize_url(url)
        if not clean_url:
            return {"ok": False, "error": "لم يتم إدخال رابط Google Sheet بعد."}
        if not clean_url.startswith(("https://", "http://")):
            return {"ok": False, "error": "الرابط غير صالح؛ يجب أن يبدأ بـ https://"}
        if "docs.google.com/spreadsheets" in clean_url:
            return {
                "ok": False,
                "error": "هذا رابط ملف الشيت نفسه وليس رابط تطبيق الويب. افتح من الشيت: الإضافات -> برمجة التطبيقات -> نشر -> عملية نشر جديدة -> تطبيق ويب، وانسخ الرابط الذي يبدأ بـ script.google.com وينتهي بـ /exec.",
            }
        if "script.google.com" in clean_url and clean_url.rstrip("/").endswith("/dev"):
            return {
                "ok": False,
                "error": "هذا رابط اختبار (/dev) ولا يعمل خارج المتصفح. انسخ رابط النشر النهائي الذي ينتهي بـ /exec من قائمة نشر -> إدارة عمليات النشر.",
            }
        if "script.google.com" in clean_url and "/macros/s/" not in clean_url:
            return {
                "ok": False,
                "error": "هذا رابط محرر الكود وليس رابط النشر. اضغط الزر الأزرق نشر -> عملية نشر جديدة -> تطبيق ويب، وانسخ الرابط الذي ينتهي بـ /exec.",
            }

        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            clean_url,
            data=body,
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "Accept": "application/json, text/plain, */*",
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            },
            method="POST",
        )
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        try:
            with opener.open(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
                return parsed if isinstance(parsed, dict) else {"ok": True, "raw": raw}
            except json.JSONDecodeError:
                lower = raw.lower()
                if "accounts.google.com" in lower or "servicelogin" in lower or "sign in" in lower:
                    return {
                        "ok": False,
                        "error": "يطلب Google تسجيل الدخول: افتح برمجة التطبيقات -> نشر -> إدارة عمليات النشر -> تعديل، واجعل (المستخدمون الذين لديهم حق الوصول = أي مستخدم) ثم احفظ.",
                    }
                return {
                    "ok": False,
                    "error": "استجابة غير متوقعة من Apps Script: تأكد من لصق كود google_sheets_script.gs بالكامل وحفظه ثم إنشاء عملية نشر جديدة.",
                }
        except urllib.error.HTTPError as exc:
            logging.warning("Google Sheets HTTP %s for %s", exc.code, clean_url[:80])
            if exc.code in (401, 403):
                return {
                    "ok": False,
                    "error": "رفض Google الوصول (403): تأكد في نافذة النشر بـ Apps Script أن (التنفيذ بصفتي = أنا) وأن (المستخدمون الذين لديهم حق الوصول = أي مستخدم)، وأن الرابط ينتهي بـ /exec ثم أنشئ عملية نشر جديدة.",
                }
            if exc.code == 404:
                return {"ok": False, "error": "الرابط غير موجود (404): تأكد من نسخ رابط تطبيق الويب بالكامل حتى نهاية /exec."}
            if exc.code == 405:
                return {"ok": False, "error": "الرابط لا يقبل الإرسال (405): تأكد أنك لصقت رابط تطبيق الويب (/exec) وليس رابط ملف الشيت."}
            return {"ok": False, "error": f"خطأ HTTP {exc.code} من Google Sheets."}
        except Exception as exc:
            return {"ok": False, "error": f"تعذر الاتصال بـ Google Sheets: {exc}"}

    @classmethod
    def test(cls, url: str) -> dict[str, Any]:
        return cls._post_json(url, {"action": "ping"})

    @classmethod
    def push_rows(cls, url: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
        if not url.strip():
            return {"configured": False, "synced": False, "error": None}
        res = cls._post_json(url, {"rows": rows})
        return {
            "configured": True,
            "synced": bool(res.get("ok")),
            "added": res.get("added", 0),
            "skipped": res.get("skipped", 0),
            "error": None if res.get("ok") else res.get("error", "فشل الإرسال إلى Google Sheet."),
        }


class FaceStore:
    """Handles saving/loading registered people and calling cv_models thread-safely."""

    def __init__(self, data_dir: Path, cfg: SettingsStore) -> None:
        self.faces_dir = Path(data_dir) / "faces"
        self.db_file = Path(data_dir) / "faces_db.json"
        self.faces_dir.mkdir(parents=True, exist_ok=True)
        self.cfg = cfg
        self._lock = threading.RLock()
        self.people: list[dict[str, Any]] = (
            json.loads(self.db_file.read_text("utf-8")) if self.db_file.exists() else []
        )

    def _save(self) -> None:
        self.db_file.write_text(json.dumps(self.people, ensure_ascii=False, indent=2), encoding="utf-8")

    def detect(self, img: np.ndarray) -> dict[str, Any]:
        h, w = img.shape[:2]
        with self._lock:
            faces = cv_models.detect_faces(img)
        boxes = [{"x": int(f[0]), "y": int(f[1]), "w": int(f[2]), "h": int(f[3])} for f in faces]
        return {"width": w, "height": h, "faces": boxes}

    def register(self, name: str, img: np.ndarray, code: str = "") -> dict[str, Any]:
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("يرجى كتابة اسم الشخص أولاً.")

        with self._lock:
            faces = cv_models.detect_faces(img)
            if not faces:
                raise ValueError("لم يتم رصد وجه واضح أمام الكاميرا. قف أمام العدسة وحاول مرة أخرى.")

            face = faces[0]
            vec = cv_models.get_face_vector(img, face).flatten().tolist()

            existing = next((p for p in self.people if p["name"].lower() == clean_name.lower()), None)
            pid = existing["id"] if existing else f"p_{uuid.uuid4().hex[:8]}"

            x, y, bw, bh = [int(v) for v in face[:4]]
            ih, iw = img.shape[:2]
            pad = int(max(bw, bh) * 0.25)
            crop = img[max(0, y - pad) : min(ih, y + bh + pad), max(0, x - pad) : min(iw, x + bw + pad)]
            if crop.size > 0:
                cv2.imwrite(str(self.faces_dir / f"{pid}.jpg"), crop)

            if existing:
                existing["code"] = code.strip() or existing.get("code", "")
                existing["embeddings"].append(vec)
                person = existing
            else:
                person = {
                    "id": pid,
                    "name": clean_name,
                    "code": code.strip(),
                    "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                    "embeddings": [vec],
                }
                self.people.insert(0, person)
            self._save()
            return self._public(person)

    def recognize(self, img: np.ndarray) -> dict[str, Any]:
        h, w = img.shape[:2]
        threshold = float(self.cfg.get()["threshold"])
        with self._lock:
            faces = cv_models.detect_faces(img)
            if not faces:
                return {"status": "no_face", "message": "لم يتم رصد أي وجه أمام الكاميرا.", "width": w, "height": h, "threshold": threshold, "faces": []}

            if not self.people:
                boxes = [{"box": {"x": int(f[0]), "y": int(f[1]), "w": int(f[2]), "h": int(f[3])}, "known": False, "person_id": None, "name": "شخص غير مسجل", "code": "", "photo_url": None, "score": 0.0, "confidence": 0.0} for f in faces]
                return {"status": "empty_db", "message": "قاعدة البيانات فارغة حالياً. سجّل أول شخص أولاً.", "width": w, "height": h, "threshold": threshold, "faces": boxes}

            results = []
            for face in faces:
                vec = cv_models.get_face_vector(img, face)
                best_person, best_score = None, -1.0
                for person in self.people:
                    for saved in person["embeddings"]:
                        score = cv_models.match_face(vec, saved)
                        if score > best_score:
                            best_score, best_person = score, person

                box = {"x": int(face[0]), "y": int(face[1]), "w": int(face[2]), "h": int(face[3])}
                conf = round(max(0.0, min(99.5, (best_score / 0.72) * 100.0)), 1)
                known = bool(best_person and best_score >= threshold)
                results.append({
                    "box": box,
                    "known": known,
                    "person_id": best_person["id"] if known else None,
                    "name": best_person["name"] if known else "شخص غير مسجل",
                    "code": best_person.get("code", "") if known else "",
                    "photo_url": f"/api/people/{best_person['id']}/photo" if known else None,
                    "score": round(max(0.0, best_score), 3),
                    "confidence": conf,
                })
            return {"status": "ok", "message": None, "width": w, "height": h, "threshold": threshold, "faces": results}

    def delete(self, pid: str) -> None:
        with self._lock:
            idx = next((i for i, p in enumerate(self.people) if p["id"] == pid), None)
            if idx is None:
                raise KeyError("الشخص غير موجود.")
            self.people.pop(idx)
            (self.faces_dir / f"{pid}.jpg").unlink(missing_ok=True)
            self._save()

    def list_people(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self._public(p) for p in self.people]

    def photo_path(self, pid: str) -> Path | None:
        p = self.faces_dir / f"{pid}.jpg"
        return p if p.exists() else None

    def counts(self) -> tuple[int, int]:
        with self._lock:
            return len(self.people), sum(len(p["embeddings"]) for p in self.people)

    @staticmethod
    def _public(p: dict[str, Any]) -> dict[str, Any]:
        return {"id": p["id"], "name": p["name"], "code": p.get("code", ""), "samples": len(p["embeddings"]), "created_at": p.get("created_at", ""), "photo_url": f"/api/people/{p['id']}/photo"}


class AttendanceLog:
    """CSV attendance store with per-(person, group, lecture, date) duplicate guard."""

    def __init__(self, csv_path: Path) -> None:
        self.csv_path = Path(csv_path)
        self.csv_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._ensure_file()

    def _ensure_file(self) -> None:
        if not self.csv_path.exists():
            self._write_rows([])

    def _read_rows(self) -> list[dict[str, str]]:
        self._ensure_file()
        with self.csv_path.open("r", newline="", encoding="utf-8-sig") as f:
            raw_rows = list(csv.DictReader(f))
        return [{col: str(r.get(col, "") or "") for col in CSV_FIELDS} for r in raw_rows]

    def _write_rows(self, rows: list[dict[str, str]]) -> None:
        with self.csv_path.open("w", newline="", encoding="utf-8-sig") as f:
            writer = csv.DictWriter(f, fieldnames=CSV_FIELDS)
            writer.writeheader()
            writer.writerows(rows)

    def record(
        self,
        person_id: str,
        name: str,
        code: str,
        group: str,
        lecture: str,
        confidence: float,
        score: float,
        sheet_url: str = "",
    ) -> dict[str, Any]:
        now = datetime.now()
        today, clock = now.strftime("%Y-%m-%d"), now.strftime("%H:%M:%S")
        clean_group = group.strip() or DEFAULT_GROUPS[0]
        clean_lecture = lecture.strip() or "المحاضرة 1"

        with self._lock:
            rows = self._read_rows()
            for row in rows:
                if (
                    row["person_id"] == person_id
                    and row["group"] == clean_group
                    and row["lecture"] == clean_lecture
                    and row["date"] == today
                ):
                    return {
                        "status": "already_recorded",
                        "group": clean_group,
                        "lecture": clean_lecture,
                        "date": today,
                        "time": row["time"],
                        "sheet": {"configured": bool(sheet_url), "synced": row["sheet_synced"] == "نعم", "error": None},
                    }

            new_row = {
                "person_id": person_id,
                "name": name,
                "code": code,
                "group": clean_group,
                "lecture": clean_lecture,
                "date": today,
                "time": clock,
                "confidence": f"{confidence:.1f}%",
                "score": f"{score:.3f}",
                "sheet_synced": "لا",
            }
            rows.append(new_row)
            self._write_rows(rows)

        # Push to Google Sheets outside the CSV file lock so network latency never blocks reads
        sheet_res = GoogleSheetSync.push_rows(sheet_url, [new_row])
        if sheet_res.get("synced"):
            with self._lock:
                rows = self._read_rows()
                for row in reversed(rows):
                    if (
                        row["person_id"] == person_id
                        and row["group"] == clean_group
                        and row["lecture"] == clean_lecture
                        and row["date"] == today
                    ):
                        row["sheet_synced"] = "نعم"
                        break
                self._write_rows(rows)

        return {
            "status": "recorded",
            "group": clean_group,
            "lecture": clean_lecture,
            "date": today,
            "time": clock,
            "sheet": sheet_res,
        }

    def sync_all_to_sheet(self, sheet_url: str) -> dict[str, Any]:
        with self._lock:
            rows = self._read_rows()
        if not rows:
            return {"ok": True, "synced": 0, "message": "لا توجد سجلات للمزامنة."}
        res = GoogleSheetSync.push_rows(sheet_url, rows)
        if not res.get("synced"):
            return {"ok": False, "error": res.get("error") or "فشل الاتصال بـ Google Sheet."}
        with self._lock:
            rows = self._read_rows()
            for r in rows:
                r["sheet_synced"] = "نعم"
            self._write_rows(rows)
        return {"ok": True, "added": res.get("added", 0), "skipped": res.get("skipped", 0), "total": len(rows)}

    def list(self, q: str = "", group: str = "", lecture: str = "", limit: int = 250) -> list[dict[str, str]]:
        with self._lock:
            rows = self._read_rows()
        if group.strip():
            rows = [r for r in rows if r["group"] == group.strip()]
        if lecture.strip():
            rows = [r for r in rows if r["lecture"] == lecture.strip()]
        needle = q.strip().lower()
        if needle:
            rows = [
                r
                for r in rows
                if needle in r["name"].lower()
                or needle in r["code"].lower()
                or needle in r["group"].lower()
                or needle in r["lecture"].lower()
                or needle in r["date"]
            ]
        return list(reversed(rows))[:limit]

    def today_count(self) -> int:
        today = datetime.now().strftime("%Y-%m-%d")
        with self._lock:
            return sum(1 for r in self._read_rows() if r["date"] == today)

    def clear(self) -> None:
        with self._lock:
            self._write_rows([])


settings = SettingsStore(DATA_DIR / "settings.json")
store = FaceStore(DATA_DIR, settings)
attendance = AttendanceLog(DATA_DIR / "attendance.csv")

app = FastAPI(title=f"{APP_TITLE} Face Recognition API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


@app.middleware("http")
async def no_cache_frontend(request: Request, call_next):
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.endswith((".html", ".js", ".css")):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/favicon.ico", include_in_schema=False)
def favicon() -> Response:
    return Response(status_code=204)


@app.exception_handler(Exception)
def unhandled_error(request: Request, exc: Exception) -> JSONResponse:
    logging.exception("Unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse(status_code=500, content={"detail": "حدث خطأ غير متوقع في الخادم."})


class ImageReq(BaseModel):
    image: str
    group: str | None = None
    lecture: str | None = None


class RegisterReq(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    code: str = Field(default="", max_length=40)
    image: str


class SettingsReq(BaseModel):
    threshold: float | None = None
    hold_seconds: int | None = None
    groups: list[str] | None = None
    current_group: str | None = None
    current_lecture: str | None = None
    google_sheet_url: str | None = None


class SheetTestReq(BaseModel):
    url: str


def _log_known_faces(res: dict[str, Any], group: str | None = None, lecture: str | None = None) -> dict[str, Any]:
    cfg = settings.get()
    use_group = (group or "").strip() or cfg["current_group"]
    use_lecture = (lecture or "").strip() or cfg["current_lecture"]
    sheet_url = cfg["google_sheet_url"]

    if res.get("status") == "ok":
        for face in res["faces"]:
            if face.get("known") and face.get("person_id"):
                face["attendance"] = attendance.record(
                    person_id=face["person_id"],
                    name=face["name"],
                    code=face.get("code", ""),
                    group=use_group,
                    lecture=use_lecture,
                    confidence=float(face["confidence"]),
                    score=float(face["score"]),
                    sheet_url=sheet_url,
                )
    res["group"] = use_group
    res["lecture"] = use_lecture
    res["attendance_today"] = attendance.today_count()
    return res


@app.get("/api/status")
def get_status() -> dict[str, Any]:
    cfg = settings.get()
    people_cnt, samples_cnt = store.counts()
    return {
        "people": people_cnt,
        "samples": samples_cnt,
        "model": "YuNet + SFace",
        "threshold": cfg["threshold"],
        "hold_seconds": cfg["hold_seconds"],
        "groups": cfg["groups"],
        "current_group": cfg["current_group"],
        "current_lecture": cfg["current_lecture"],
        "google_sheet_url": cfg["google_sheet_url"],
        "google_sheet_connected": bool(cfg["google_sheet_url"]),
        "attendance_today": attendance.today_count(),
    }


@app.post("/api/settings")
def update_settings(req: SettingsReq) -> dict[str, Any]:
    settings.update(**req.model_dump())
    return get_status()


@app.get("/api/sheets/script")
def get_apps_script() -> dict[str, str]:
    text = SCRIPT_PATH.read_text(encoding="utf-8") if SCRIPT_PATH.exists() else ""
    return {"script": text}


@app.post("/api/sheets/test")
def test_google_sheet(req: SheetTestReq) -> dict[str, Any]:
    clean_url = GoogleSheetSync.normalize_url(req.url)
    res = GoogleSheetSync.test(clean_url)
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("error", "فشل الاتصال بـ Google Sheet."))
    settings.update(google_sheet_url=clean_url)
    return {
        "ok": True,
        "url": clean_url,
        "spreadsheet": res.get("spreadsheet", "Google Sheet"),
        "status": get_status(),
    }


@app.post("/api/sheets/sync-all")
def sync_all_to_google_sheet() -> dict[str, Any]:
    url = settings.get()["google_sheet_url"]
    if not url:
        raise HTTPException(status_code=400, detail="يرجى حفظ رابط Google Sheet أولاً من الإعدادات.")
    res = attendance.sync_all_to_sheet(url)
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("error", "فشلت المزامنة."))
    return res


@app.post("/api/detect")
def detect_faces(req: ImageReq) -> dict[str, Any]:
    try:
        return store.detect(decode_image(req.image))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/register")
def register_person(req: RegisterReq) -> dict[str, Any]:
    try:
        person = store.register(req.name, decode_image(req.image), req.code)
        return {"person": person, "status": get_status()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/register-file")
def register_file(name: str = Form(...), code: str = Form(""), file: UploadFile = File(...)) -> dict[str, Any]:
    try:
        person = store.register(name, decode_image(file.file.read()), code)
        return {"person": person, "status": get_status()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/recognize")
def recognize_face(req: ImageReq) -> dict[str, Any]:
    try:
        return _log_known_faces(store.recognize(decode_image(req.image)), req.group, req.lecture)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/recognize-file")
def recognize_file(
    group: str = Form(""),
    lecture: str = Form(""),
    file: UploadFile = File(...),
) -> dict[str, Any]:
    try:
        return _log_known_faces(store.recognize(decode_image(file.file.read())), group or None, lecture or None)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/people")
def list_people() -> dict[str, Any]:
    return {"people": store.list_people()}


@app.delete("/api/people/{person_id}")
def delete_person(person_id: str) -> dict[str, Any]:
    try:
        store.delete(person_id)
        return {"deleted_id": person_id, "status": get_status()}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.get("/api/people/{person_id}/photo")
def get_photo(person_id: str) -> FileResponse:
    path = store.photo_path(person_id)
    if path is None:
        raise HTTPException(status_code=404, detail="Photo not found")
    return FileResponse(path, media_type="image/jpeg")


@app.get("/api/attendance")
def list_attendance(
    q: str = Query(default=""),
    group: str = Query(default=""),
    lecture: str = Query(default=""),
) -> dict[str, Any]:
    return {
        "records": attendance.list(q=q, group=group, lecture=lecture),
        "today_count": attendance.today_count(),
    }


@app.delete("/api/attendance")
def clear_attendance() -> JSONResponse:
    attendance.clear()
    return JSONResponse({"cleared": True, "today_count": 0})


@app.get("/api/attendance/export")
def export_attendance() -> FileResponse:
    return FileResponse(
        attendance.csv_path,
        media_type="text/csv; charset=utf-8",
        filename=f"{APP_TITLE.lower().replace(' ', '_')}_attendance.csv",
    )


@app.get("/healthz")
def healthz() -> dict[str, bool]:
    return {"ok": True}


app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")


if __name__ == "__main__":
    url = f"http://{HOST}:{PORT}"
    print("=" * 52)
    print(f"  {APP_TITLE} - Face Recognition (YuNet + SFace)")
    print(f"  URL: {url}")
    print("=" * 52)
    if os.environ.get("NO_BROWSER") != "1" and not os.environ.get("RENDER") and not os.environ.get("PORT"):
        threading.Timer(1.2, lambda: webbrowser.open(f"http://127.0.0.1:{PORT}")).start()
    uvicorn.run(app, host=HOST, port=PORT)
