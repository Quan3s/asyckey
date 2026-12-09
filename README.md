# Async Key System

Key system cho Roblox: server **Node.js không dùng npm package nào** (chỉ built-in modules), key lưu trong **GitHub Gist**, admin tạo key kèm hạn sử dụng (`-1` = vĩnh viễn), và script Roblox có thể xác minh key qua API.

Key có định dạng: `ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY`

## Cấu trúc

```
roblox-keysystem/
├── server.js            # HTTP server + API + admin API (Node built-ins)
├── package.json         # không có dependencies
├── keysystem.lua        # Loader cho Roblox (GUI nhập key → xác minh → chạy script)
├── static/
│   ├── index.html       # Trang kiểm tra key
│   └── admin.html       # Menu admin
├── tests/server.test.js # Test bằng node:test
├── data/keys.json       # Chỉ dùng khi chưa cấu hình Gist
└── README.md
```

## Chạy thử

Yêu cầu Node.js 20+ (đã dùng built-in `fetch`).

```bash
cd roblox-keysystem
npm start          # hoặc: node server.js
# mở http://localhost:8080  (admin: http://localhost:8080/admin)
```

Chạy test:

```bash
npm test           # hoặc: node --test tests/
```

Mặc định chưa cấu hình Gist thì key lưu vào `data/keys.json`. Mật khẩu admin mặc định: `11082012`.

## Cấu hình lưu key vào GitHub Gist

1. Tạo Personal Access Token (classic) có scope **gist** hoặc fine-grained token có quyền Gists → Read/Write.
2. Tạo một **secret gist** với file `keys.json`, nội dung:

   ```json
   {"keys": {}}
   ```

   Có thể tạo nhanh bằng `gh`:

   ```bash
   gh gist create --secret -d "async-key-system" keys.json
   ```

   Hoặc bằng curl:

   ```bash
   curl -X POST https://api.github.com/gists \
     -H "Authorization: Bearer $GITHUB_TOKEN" \
     -H "Accept: application/vnd.github+json" \
     -d '{"description":"async-key-system","public":false,"files":{"keys.json":{"content":"{\"keys\": {}}"}}}'
   ```

3. Chạy server với biến môi trường:

   ```bash
   export GITHUB_TOKEN="ghp_..."
   export GIST_ID="<id của gist>"
   export ADMIN_PASSWORD="mat-khau-moi"
   node server.js
   ```

   Khi đã có `GITHUB_TOKEN` + `GIST_ID`, mọi key được đọc/ghi trực tiếp vào Gist (không dùng file local nữa).

### Biến môi trường

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `PORT` | `8080` | Cổng server |
| `ADMIN_PASSWORD` | `11082012` | Mật khẩu admin |
| `GITHUB_TOKEN` | — | Token GitHub có quyền gist |
| `GIST_ID` | — | ID gist chứa file key |
| `GIST_FILENAME` | `keys.json` | Tên file trong gist |
| `SESSION_TTL` | `43200` | Thời gian sống phiên admin (giây) |
| `READ_CACHE_TTL` | `5` | Cache đọc gist (giây) để giảm rate limit |

> Không commit token. Trên Railway, thêm các biến này trong tab **Variables** của service.

## API cho script Roblox

### `GET /api/validate?key=<KEY>&account=<ROBLOX_USERNAME>` (hoặc `POST /api/validate` JSON `{"key": "...", "account": "..."}`)

Key hợp lệ:

```json
{
  "valid": true,
  "status": "active",
  "key": "ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY",
  "script": "loadstring(game:HttpGet(\"https://...\"))()",
  "expires_at": 1767225600,
  "max_accounts": 1,
  "accounts_used": 1
}
```

Key sai / hết hạn / bị thu hồi / hết account:

```json
{ "valid": false, "reason": "expired", "message": "Key đã hết hạn." }
```

`expires_at` là Unix timestamp; `null` = vĩnh viễn.

Nếu key được giới hạn account (`max_accounts`), `account` là bắt buộc. Lần xác minh đầu tiên sẽ bind account đó vào key; các account khác bị từ chối (`reason: "account_limit"`) khi key đã đủ số account. Loader tự gửi `game.Players.LocalPlayer.Name`.

### `GET /api/script?key=<KEY>&account=<ROBLOX_USERNAME>`

Trả về **script dạng text** đã gán cho key, dùng trực tiếp với loadstring:

```lua
local account = game:GetService("Players").LocalPlayer.Name
loadstring(game:HttpGet("https://your-domain/api/script?key=ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY&account=" .. account))()
```

Nếu key không hợp lệ, endpoint trả về một đoạn Lua `error(...)` để báo lỗi rõ ràng.

## Admin

Mở `/admin`, đăng nhập bằng mật khẩu admin. Có thể:

- Tạo key với thời hạn (phút/giờ/ngày) hoặc vĩnh viễn (`-1`).
- Đặt **số account tối đa** dùng key (`-1` = không giới hạn). Account Roblox được bind ở lần xác minh đầu tiên, admin xem được danh sách account và có thể reset.
- Gán script cho key: dán nguyên script hoặc một dòng `loadstring(...)`. Nếu chỉ dán URL thuần, tool tự bọc thành `loadstring(game:HttpGet("URL"))()`.
- Xem trạng thái, hạn dùng, sửa script/gia hạn, thu hồi hoặc xóa key.
- **Load keysystem**: dán script gốc và tạo loader Luau có menu nhập key (drag được, hỗ trợ PC + mobile, có nút Hủy). Loader chỉ chạy script gốc sau khi key hợp lệ, rồi copy/tải file `.lua`.

## Roblox loader

Mở `keysystem.lua`, sửa dòng đầu:

```lua
local API_URL = "https://your-app.up.railway.app"
```

Sau đó chạy file này bằng executor. Loader hiện hộp thoại nhập key, xác minh qua API rồi tự chạy script gắn với key.

## Deploy lên Railway

Tạo service từ thư mục này (Railpack tự nhận Node qua `package.json`), start command:

```bash
node server.js
```

Sau đó đặt `ADMIN_PASSWORD`, `GITHUB_TOKEN`, `GIST_ID` trong Variables.

> Khi deploy nên cấu hình Gist: filesystem của service là tạm thời, nếu lưu local thì key sẽ mất sau mỗi lần redeploy/restart.
