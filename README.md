# Async Key System

Key system cho Roblox: server **Node.js không dùng npm package nào** (chỉ built-in modules), key lưu trong **GitHub Gist**, admin tạo key kèm hạn sử dụng (`-1` = vĩnh viễn) và giới hạn account, script Roblox xác minh key qua API.

Key có định dạng: `ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY`

## Cấu trúc

```
asyckey/
├── server.js            # HTTP server + API + admin API (Node built-ins)
├── package.json         # không có dependencies
├── keysystem.lua        # Loader Roblox: menu nhập key → xác minh → tải script
├── static/
│   ├── index.html       # Trang kiểm tra key (chỉ đọc, không bind account)
│   └── admin.html       # Menu admin
├── tests/server.test.js # Test bằng node:test
├── data/keys.json       # Chỉ dùng khi chưa cấu hình Gist
└── README.md
```

## Chạy thử

Yêu cầu Node.js 20+ (dùng built-in `fetch`).

```bash
git clone <repo-url> asyckey
cd asyckey
ADMIN_PASSWORD="mat-khau-cua-ban" npm start   # hoặc: ADMIN_PASSWORD=... node server.js
# mở http://localhost:8080  (admin: http://localhost:8080/admin)
```

`ADMIN_PASSWORD` là bắt buộc: thiếu biến này server sẽ không khởi động.

Chạy test:

```bash
npm test           # hoặc: node --test
```

Mặc định chưa cấu hình Gist thì key lưu vào `data/keys.json`.

## Cấu hình lưu key vào GitHub Gist

1. Tạo Personal Access Token (classic) có scope **gist** hoặc fine-grained token có quyền Gists → Read/Write.
2. Tạo một **secret gist** với file `keys.json`, nội dung:

   ```json
   {"keys": {}}
   ```

   Có thể tạo nhanh bằng `gh`:

   ```bash
   echo '{"keys": {}}' > keys.json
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

Mỗi lần ghi, server lưu bản backup vào `keys.json.bak` trong gist và từ chối ghi nếu gist đã bị process khác sửa. Nếu file gist bị hỏng JSON hoặc thiếu `keys`, server báo lỗi chứ không ghi đè làm mất key.

### Biến môi trường

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `PORT` | `8080` | Cổng server |
| `ADMIN_PASSWORD` | — (bắt buộc) | Mật khẩu admin |
| `GITHUB_TOKEN` | — | Token GitHub có quyền gist |
| `GIST_ID` | — | ID gist chứa file key |
| `GIST_FILENAME` | `keys.json` | Tên file trong gist |
| `SESSION_TTL` | `43200` | Thời gian sống phiên admin (giây) |
| `READ_CACHE_TTL` | `5` | Cache đọc gist (giây) để giảm rate limit |
| `TRUST_PROXY` | `0` | Bật `1` khi chạy sau proxy (Railway) để lấy IP từ X-Forwarded-For |
| `ALLOW_INSECURE_HTTP` | `0` | Cho phép API URL http:// khi tạo loader (mặc định chỉ https, trừ localhost) |
| `RATE_LIMIT_PER_MIN` | `60` | Số request/phút cho mỗi IP vào `/api/validate`, `/api/check`, `/api/script` |
| `RATE_LIMIT_BURST` | `15` | Số request dồn tối đa |

> Không commit token. Trên Railway, thêm các biến này trong tab **Variables** của service.

## API cho script Roblox

### `GET/POST /api/validate`

`GET /api/validate?key=<KEY>&account=<USERNAME>&user_id=<ID>` hoặc POST JSON:

```json
{ "key": "ASYNCTAS-...", "account": "Username", "user_id": 123456 }
```

Key hợp lệ:

```json
{
  "valid": true,
  "status": "active",
  "key": "ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY",
  "expires_at": 1767225600,
  "max_accounts": 1,
  "accounts_used": 1
}
```

Key sai / hết hạn / bị thu hồi / hết account:

```json
{ "valid": false, "reason": "expired", "message": "Key đã hết hạn." }
```

- `expires_at`: Unix timestamp, `null` = vĩnh viễn.
- Nếu key có giới hạn account, `account` là bắt buộc và phải đúng dạng `^[A-Za-z0-9_]{3,20}$`. Có thể gửi kèm `user_id` (số) và `hwid` (8-128 ký tự `[A-Za-z0-9_.:-]`). Lần đầu xác minh sẽ bind account + user_id + hwid vào key; các lần sau khớp theo `user_id`, nếu thiếu thì theo `hwid`, cuối cùng mới theo tên account. Account khác bị từ chối với `reason: "account_limit"`.
- `/api/validate` **không trả script**. Script chỉ trả qua `/api/script`.

### `GET/POST /api/check`

Cùng tham số như `/api/validate` nhưng **chỉ đọc**: không bind account, không ghi gì. Dùng cho trang kiểm tra key. Trả thêm `can_bind: true` nếu account có thể dùng key.

### `GET/POST /api/script`

Cùng tham số như `/api/validate`, trả về **script dạng text** đã gán cho key để loadstring:

```lua
local account = game:GetService("Players").LocalPlayer.Name
loadstring(game:HttpGet("https://your-domain/api/script?key=ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY&account=" .. account))()
```

Nếu key không hợp lệ, endpoint trả về một đoạn Lua `error(...)`.

## Admin

Mở `/admin`, đăng nhập bằng mật khẩu admin (cookie phiên `HttpOnly`). Có thể:

- Tạo key với thời hạn (phút/giờ/ngày) hoặc vĩnh viễn (`-1`).
- Đặt **số account tối đa** dùng key (`-1` = không giới hạn), xem account đã bind và reset.
- Gán script cho key: dán nguyên script hoặc một dòng `loadstring(...)`. Nếu chỉ dán URL thuần, tool tự bọc thành `loadstring(game:HttpGet("URL"))()`.
- Xem trạng thái, hạn dùng, sửa script/gia hạn, thu hồi hoặc xóa key.
- **Load keysystem**: chọn API URL và tạo loader Luau có menu nhập key (drag được, hỗ trợ PC + mobile, nút Hủy, tự lưu key nếu executor hỗ trợ file), copy hoặc tải file `.lua`. Loader không chứa script gốc: script được server trả sau khi key hợp lệ.

Đăng nhập admin: sai **3 lần** sẽ khóa **30 phút** theo IP thật (khi chạy sau proxy nhớ bật `TRUST_PROXY=1`).

## Roblox loader

Mở `keysystem.lua`, sửa dòng đầu:

```lua
local API_URL = "https://your-app.up.railway.app"
```

Loader tự lấy `account`/`user_id` từ môi trường executor: ưu tiên hàm riêng nếu có (`getname`, `getuserid`...), fallback về `LocalPlayer.Name` / `LocalPlayer.UserId`; HWID lấy từ `gethwid()` hoặc `get_hwid()` nếu executor hỗ trợ. Loader gửi kèm các giá trị này, ưu tiên POST (`game:HttpPost`) và fallback GET. Sau khi key hợp lệ, loader gọi `/api/script` để lấy script và chạy.

## Deploy lên Railway

Tạo service từ thư mục này (Railpack tự nhận Node qua `package.json`), start command:

```bash
node server.js
```

`railway.json` đã cấu hình healthcheck `/api/health`. Đặt `ADMIN_PASSWORD`, `GITHUB_TOKEN`, `GIST_ID`, và `TRUST_PROXY=1` trong Variables.

> Khi deploy nên cấu hình Gist: filesystem của service là tạm thời, nếu lưu local thì key sẽ mất sau mỗi lần redeploy/restart.
