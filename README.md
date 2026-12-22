# Cờ tướng online

## Chạy

```bash
npm install          # hoặc yarn
PORT=3456 npm start  # đổi cổng nếu 3000 đang bận
cloudflared tunnel --url http://localhost:3456
```

Mở link Cloudflare, bấm **Tạo phòng** rồi gửi link mời cho bạn bè.

## Chơi với máy (Pikafish)

1. Tải Pikafish từ trang phát hành chính thức: https://github.com/official-pikafish/Pikafish/releases
2. Giải nén, đặt **file chạy** (ví dụ `pikafish-avx2`) và file **`pikafish.nnue`** vào thư mục `engine/` cạnh `server.js`.
3. Trên Linux/macOS cấp quyền chạy: `chmod +x engine/pikafish-avx2`
4. Chạy lại server. Dòng log đầu tiên sẽ báo "Đã thấy engine Pikafish".

Nếu file chạy nằm chỗ khác: `PIKAFISH=/duong/dan/pikafish npm start`
(file `.nnue` phải nằm cùng thư mục với file chạy).

Chơi với máy luôn dùng luật chuẩn, bạn cầm quân Đỏ đi trước.
Độ khó: Dễ (độ sâu 1), Vừa (độ sâu 4), Khó (1,5 giây mỗi nước).

## Cài đặt luật (chơi với người)

Chủ phòng (quân Đỏ) tick các luật trước nước đi đầu tiên: sĩ ra khỏi cung, tượng qua sông,
mã không bị chặn chân, thêm 1 hàng ở mỗi đầu, thêm 1 cột ở mỗi bên, tốt qua sông đi chéo tiến.

Pikafish là phần mềm GPL v3: nếu bạn phân phối lại cùng engine, hãy kèm giấy phép và mã nguồn của nó.
