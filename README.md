# Chau's Reading LAB

Web luyện đọc với hai mục. *Designed by Le Bao Chau.*

- **Reading for PTE** (`index.html#pte`): hai folder Reading và Listening, mỗi folder có 4 chủ đề Money, Education, Science, Others.
- **Reading for IELTS** (`ielts.html`): dán link bài báo bất kỳ → web mở khoá bài, đọc có bấm giờ, highlight, tra từ Oxford và collocation, làm bài IELTS Reading do AI soạn, có đáp án và nút chỉ tới câu chứa thông tin, có tóm tắt tiếng Anh.

Trang web (GitHub Pages): https://lebaochau231hanu-cmyk.github.io/chau-readinglab/

## Reading for PTE

- `index.html`: giao diện (trang chủ, làm bài, kết quả, ôn từ vựng)
- `tests.js`: ngân hàng bài. Thứ tự trong file = thứ tự trên trang chủ.
  - `group`: nhóm hiện trên trang chủ
  - `skill: "listening"`: đưa bài vào folder Listening (không ghi = Reading)
  - `hidden: true`: ẩn bài khỏi trang chủ (vẫn mở được bằng link `#MÃBÀI`)

Link từng bài: `https://lebaochau231hanu-cmyk.github.io/chau-readinglab/#RFIB0001`

## Reading for IELTS

- `ielts.html`: toàn bộ giao diện (tiếng Anh).
- `apps-script-ielts.gs`: phần "máy chủ" chạy trên Google Apps Script. Nó lưu mọi bài vào Google Sheet (để gửi link cho học sinh là thấy đúng bài đó), lấy nội dung bài báo, gọi AI soạn câu hỏi + tóm tắt, và tra từ điển Oxford.

Link bài cho học sinh có dạng `.../ielts.html#t=MÃBÀI` (bấm **Copy student link**).

### Cài đặt một lần

1. Tạo một Google Sheet mới → **Extensions → Apps Script** → xoá code mẫu, dán toàn bộ `apps-script-ielts.gs` → Save.
2. Bấm bánh răng **Project Settings → Script Properties → Add script property**:
   - `TEACHER_PIN`: mã PIN chỉ cô biết (để thêm / xoá / soạn lại bài).
   - Một trong hai khoá AI:
     - `ANTHROPIC_API_KEY`: khoá Claude (console.anthropic.com → API Keys). Câu hỏi chất lượng tốt nhất, mỗi bài tốn khoảng vài cent.
     - `GEMINI_API_KEY`: khoá Gemini (aistudio.google.com → Get API key). Có gói miễn phí.
3. **Deploy → New deployment → Web app**, Execute as: **Me**, Who has access: **Anyone** → Deploy → cho phép quyền → copy link `/exec`.
4. Dán link đó vào `ielts.html`, dòng `const API_URL = "";` (hoặc gửi link cho Claude để cập nhật).

Mỗi lần sửa script: **Deploy → Manage deployments → Edit → Version: New version** (link giữ nguyên).

Chưa cài thì trang vẫn chạy được trên máy đang dùng (lưu trong trình duyệt), nhưng chưa gửi link cho học sinh được và chưa có câu hỏi AI.

### Ghi chú

- "Mở khoá" bài: đọc được hầu hết báo mở và báo có paywall mềm. Báo khoá cứng (vd. FT, một số bài NYT) thì web thử bản lưu trên Internet Archive; nếu vẫn không được, bấm **Paste the text yourself** để dán chữ vào.
- Tra từ: bản Oxford lấy từ Oxford Learner's Dictionaries; nếu Oxford chặn thì hiện bản Free Dictionary kèm link Oxford. Collocation/cụm từ do AI giải thích theo kiểu Oxford Collocations Dictionary, kèm link OZDIC.
