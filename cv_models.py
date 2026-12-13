"""نموذج التعرف على الوجه الجاهز باستخدام OpenCV (YuNet + SFace)."""

from pathlib import Path
import cv2
import numpy as np

THRESHOLD = 0.363  # درجة التشابه المطلوبة للتأكد أنه نفس الشخص
MODELS = Path(__file__).resolve().parent / "models"

# 1. تحميل النموذجين المدربين جاهزاً
detector = cv2.FaceDetectorYN.create(str(MODELS / "yunet.onnx"), "", (320, 320), score_threshold=0.65)
recognizer = cv2.FaceRecognizerSF.create(str(MODELS / "sface.onnx"), "")


def detect_faces(img):
    """اكتشاف الوجوه في الصورة وإرجاعها مرتبة من الأكبر للأصغر."""
    h, w = img.shape[:2]
    detector.setInputSize((w, h))
    _, faces = detector.detect(img)
    if faces is None:
        return []
    return sorted(list(faces), key=lambda f: float(f[2] * f[3]), reverse=True)


def get_face_vector(img, face):
    """استخراج بصمة الوجه (128 رقم) من الوجه المكتشف."""
    aligned = recognizer.alignCrop(img, face)
    return recognizer.feature(aligned)


def match_face(vec1, vec2):
    """حساب درجة التشابه بين وجهين (0.363 أو أكثر = نفس الشخص)."""
    v1 = np.array(vec1, dtype=np.float32).reshape(1, -1)
    v2 = np.array(vec2, dtype=np.float32).reshape(1, -1)
    return float(recognizer.match(v1, v2, cv2.FaceRecognizerSF_FR_COSINE))
