// =========================================================================
// Google Apps Script — ربط نظام التعرف على الوجه بـ Google Sheets
// =========================================================================
// طريقة التفعيل (مرة واحدة فقط خلال دقيقة):
// 1. افتح ملف Google Sheet جديد من drive.google.com أو sheets.google.com
// 2. من القائمة العلوية اختر: Extensions (الإضافات) -> Apps Script
// 3. امسح أي كود موجود والصق هذا الكود بالكامل ثم اضغط حفظ (Ctrl+S)
// 4. اضغط زر Deploy (نشر) -> New deployment (نشر جديد)
// 5. اختر النوع: Web app
//    - Execute as: Me
//    - Who has access: Anyone
// 6. اضغط Deploy ووافق على الصلاحيات ثم انسخ رابط Web app URL
// 7. الصق الرابط داخل صفحة الإعدادات في المشروع واضغط «حفظ واختبار»
// =========================================================================

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents || "{}");

    if (data.action === "ping") {
      return jsonOut({
        ok: true,
        status: "pong",
        spreadsheet: SpreadsheetApp.getActiveSpreadsheet().getName()
      });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var rows = Array.isArray(data.rows) ? data.rows : [data];
    var added = 0;
    var skipped = 0;

    rows.forEach(function (item) {
      var groupName = String(item.group || "المجموعة 1").trim() || "المجموعة 1";
      var sheet = ss.getSheetByName(groupName);
      if (!sheet) {
        sheet = ss.insertSheet(groupName);
        sheet.appendRow([
          "الاسم",
          "الكود",
          "المجموعة",
          "المحاضرة",
          "التاريخ",
          "الوقت",
          "نسبة التطابق"
        ]);
        sheet.getRange(1, 1, 1, 7).setFontWeight("bold");
        sheet.setFrozenRows(1);
      }

      var name = String(item.name || "").trim();
      var code = String(item.code || "").trim();
      var lecture = String(item.lecture || "المحاضرة 1").trim();
      var dateStr = String(item.date || "").trim();
      var timeStr = String(item.time || "").trim();
      var conf = String(item.confidence || "").trim();

      // منع التكرار لنفس الشخص في نفس المجموعة ونفس المحاضرة ونفس التاريخ
      var existing = sheet.getDataRange().getValues();
      var duplicate = false;
      for (var i = 1; i < existing.length; i++) {
        if (
          String(existing[i][0]).trim() === name &&
          String(existing[i][3]).trim() === lecture &&
          String(existing[i][4]).trim() === dateStr
        ) {
          duplicate = true;
          break;
        }
      }

      if (duplicate) {
        skipped++;
      } else {
        sheet.appendRow([name, code, groupName, lecture, dateStr, timeStr, conf]);
        added++;
      }
    });

    return jsonOut({
      ok: true,
      status: added > 0 ? "recorded" : "already_recorded",
      added: added,
      skipped: skipped
    });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

function doGet() {
  return jsonOut({ ok: true, message: "Face Recognition Google Sheets Webhook Ready" });
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
