================================================================================
TSUSUICIDE WEB PWA v1.0 — HƯỚNG DẪN CHẠY & ĐƯA LÊN MẠNG (0 ĐỒNG, 0 BUILD)
================================================================================
1. CHẠY THỬ NGAY TRÊN MÁY TÍNH (WINDOWS / LINUX):
   - Giải nén thư mục `tsusuicide-web`.
   - Mở Terminal / PowerShell ngay trong thư mục `tsusuicide-web` và gõ:
       python -m http.server 8080
   - Mở trình duyệt (Chrome / Brave / Edge) truy cập: http://localhost:8080
   (Lưu ý: Nên mở qua localhost thay vì double-click file:// để ES Modules,
    PWA và bộ nhớ cục bộ hoạt động đầy đủ 100%.)

2. ĐƯA LÊN GITHUB PAGES (TÍCH HỢP THẲNG VÀO tshusui.github.io):
   - Cách A (Đặt thành thư mục con trên trang sẵn có):
     Chép toàn bộ thư mục `tsusuicide-web` vào repo `tshusui.github.io` và đổi
     tên thư mục thành `tsusuicide`, rồi git add / commit / push.
     -> Truy cập ngay tại: https://tshusui.github.io/tsusuicide/
   - Cách B (Cloudflare Pages miễn phí, cực nhanh):
     Vào dash.cloudflare.com -> Workers & Pages -> Create -> Pages ->
     Upload assets -> Kéo thả thư mục `tsusuicide-web` vào -> Deploy.

3. CÀI THÀNH APP (PWA) TRÊN ĐIỆN THOẠI & PC:
   - Windows / Linux (Chrome / Brave / Edge): Bấm nút "Cài PWA" ở góc trên phải
     (hoặc icon cài đặt trên thanh địa chỉ).
   - iOS (Safari): Mở link web -> bấm nút Chia sẻ -> "Thêm vào MH chính".
   - Android (Chrome / Brave): Mở link -> Menu 3 chấm -> "Cài đặt ứng dụng".

4. ĐỒNG BỘ MỞ ĐÀI 1 LINK VỚI APP ANDROID TSUSUICIDE v5.2.0:
   - Bản Web dùng chung 100% kênh `ntfy.sh` (`tsusuicide_radio_v520_<slug>`).
   - Android bấm "Mở đài ngay" -> lấy mã `tsu-xxxxx` -> dán vào tab "Đài 1 link"
     trên Web (hoặc mở thẳng https://.../tsusuicide/?live=tsu-xxxxx).
   - Cả hai tự đồng bộ bài phát, Pass the Aux, Ghi chú mốc giây và gửi/áp dụng
     trực tiếp Profile PEQ 10-Band qua lại giữa Android <-> PC <-> iOS.
================================================================================
