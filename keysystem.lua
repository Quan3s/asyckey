--[[
    Async Key System - Roblox Loader
    ---------------------------------
    Sửa API_URL bên dưới thành URL server keysystem của bạn (khuyến nghị HTTPS).

    Loader gửi key + account Roblox lên server để xác minh, sau đó tải script
    đã gán cho key từ /api/script và chạy bằng loadstring.

    Yêu cầu: executor hỗ trợ loadstring + game:HttpGet (hoặc game:HttpPost).
]]

local API_URL = "https://your-app.up.railway.app"

-- ===========================================================================
-- Services
-- ===========================================================================
local Players = game:GetService("Players")
local HttpService = game:GetService("HttpService")
local UserInputService = game:GetService("UserInputService")
local TweenService = game:GetService("TweenService")

local player = Players.LocalPlayer
local playerGui = player:WaitForChild("PlayerGui")
local KEY_FILE = "async_keysystem_key.txt"

-- Lấy thông tin account từ executor nếu có hàm riêng, fallback về LocalPlayer.
local function firstResult(...)
    local count = select("#", ...)
    for index = 1, count do
        local fn = select(index, ...)
        if type(fn) == "function" then
            local ok, value = pcall(fn)
            if ok and value ~= nil and tostring(value) ~= "" then
                return value
            end
        end
    end
    return nil
end

local function resolveAccountName()
    local candidate = firstResult(getname, getusername, get_account_name)
    if type(candidate) == "string" and candidate:match("^[%w_]+$")
        and #candidate >= 3 and #candidate <= 20 then
        return candidate
    end
    return player.Name
end

local function resolveUserId()
    local candidate = tonumber(firstResult(getuserid, get_user_id, getaccountid))
    if candidate and candidate > 0 then
        return candidate
    end
    return player.UserId
end

local function normalizeHwid(value)
    local hex = tostring(value):gsub(".", function(char)
        return string.format("%02x", string.byte(char))
    end)
    if #hex > 256 then
        hex = hex:sub(1, 256)
    end
    return hex
end

local function resolveHwid()
    local candidate = firstResult(gethwid, get_hwid)
    if candidate ~= nil then
        return normalizeHwid(candidate)
    end
    return ""
end

local accountName = resolveAccountName()
local accountId = resolveUserId()
local hwid = resolveHwid()

local existing = playerGui:FindFirstChild("AsyncKeySystem")
if existing then
    existing:Destroy()
end

if API_URL:sub(1, 7) ~= "https://"
    and not API_URL:match("^http://localhost")
    and not API_URL:match("^http://127%.0%.0%.1") then
    warn("[Async Key System] API_URL nên dùng HTTPS để tránh bị đánh cắp key/script.")
end

-- ===========================================================================
-- Helpers
-- ===========================================================================
local C = {
    panel = Color3.fromRGB(17, 19, 28),
    panelHi = Color3.fromRGB(26, 29, 43),
    field = Color3.fromRGB(11, 13, 21),
    line = Color3.fromRGB(44, 48, 68),
    text = Color3.fromRGB(238, 240, 247),
    muted = Color3.fromRGB(139, 144, 166),
    accent = Color3.fromRGB(108, 123, 255),
    accentHi = Color3.fromRGB(126, 139, 255),
    accent2 = Color3.fromRGB(180, 92, 255),
    green = Color3.fromRGB(61, 220, 151),
    red = Color3.fromRGB(255, 95, 109),
    amber = Color3.fromRGB(255, 182, 72),
}

local function new(class, props, parent)
    local object = Instance.new(class)
    for property, value in pairs(props or {}) do
        object[property] = value
    end
    if parent then
        object.Parent = parent
    end
    return object
end

local function corner(parent, radius)
    return new("UICorner", { CornerRadius = UDim.new(0, radius) }, parent)
end

local function stroke(parent, color, transparency)
    return new("UIStroke", {
        Color = color or C.line,
        Thickness = 1,
        Transparency = transparency or 0,
    }, parent)
end

local function label(props, parent)
    props.BackgroundTransparency = 1
    props.BorderSizePixel = 0
    return new("TextLabel", props, parent)
end

local function urlEncode(text)
    return (tostring(text):gsub("([^%w%-%._~])", function(char)
        return string.format("%%%02X", string.byte(char))
    end))
end

-- ===========================================================================
-- Key đã lưu (nếu executor hỗ trợ file)
-- ===========================================================================
local function readSavedKey()
    if type(isfile) ~= "function" or type(readfile) ~= "function" then
        return ""
    end
    local ok, exists = pcall(isfile, KEY_FILE)
    if not ok or not exists then
        return ""
    end
    local readOk, content = pcall(readfile, KEY_FILE)
    if readOk and type(content) == "string" then
        return content:gsub("%s+", "")
    end
    return ""
end

local function saveKey(key)
    if type(writefile) == "function" then
        pcall(writefile, KEY_FILE, key)
    end
end

-- ===========================================================================
-- Networking (POST trước, fallback GET để không lộ key trên URL nếu được)
-- ===========================================================================
local accountQuery = "account=" .. urlEncode(accountName) .. "&user_id=" .. tostring(accountId)
if hwid ~= "" then
    accountQuery = accountQuery .. "&hwid=" .. urlEncode(hwid)
end

local function httpPost(path, payload)
    if type(game.HttpPost) ~= "function" then
        return nil
    end
    local ok, body = pcall(game.HttpPost, game, API_URL .. path, HttpService:JSONEncode(payload), "application/json")
    if ok and type(body) == "string" and body ~= "" then
        return body
    end
    return nil
end

local function httpGet(path, query)
    local url = API_URL .. path
    if query and query ~= "" then
        url = url .. "?" .. query
    end
    local ok, body = pcall(game.HttpGet, game, url)
    if ok and type(body) == "string" then
        return body
    end
    return nil
end

local function decodeJson(body)
    if type(body) ~= "string" then
        return nil
    end
    local ok, data = pcall(function()
        return HttpService:JSONDecode(body)
    end)
    if ok and type(data) == "table" then
        return data
    end
    return nil
end

local function validateKey(key)
    local payload = { key = key, account = accountName, user_id = accountId, hwid = hwid }
    local data = decodeJson(httpPost("/api/validate", payload))
    if not data or data.valid == nil then
        data = decodeJson(httpGet("/api/validate", "key=" .. urlEncode(key) .. "&" .. accountQuery))
    end
    if not data then
        return nil, "Không kết nối được server keysystem."
    end
    if data.valid == nil then
        return nil, data.error or "Server trả về dữ liệu không hợp lệ."
    end
    return data
end

local function fetchScript(key)
    local payload = { key = key, account = accountName, user_id = accountId, hwid = hwid }
    local body = httpPost("/api/script", payload)
    if not body or body:sub(1, 1) == "{" then
        body = httpGet("/api/script", "key=" .. urlEncode(key) .. "&" .. accountQuery)
    end
    return body
end

-- ===========================================================================
-- Responsive layout
-- ===========================================================================
local camera = workspace.CurrentCamera
local viewport = camera and camera.ViewportSize or Vector2.new(1280, 720)
local panelWidth = math.clamp(viewport.X - 36, 292, 430)
local panelHeight = 300

-- ===========================================================================
-- GUI
-- ===========================================================================
local gui = new("ScreenGui", {
    Name = "AsyncKeySystem",
    ResetOnSpawn = false,
    ZIndexBehavior = Enum.ZIndexBehavior.Sibling,
    DisplayOrder = 999,
    IgnoreGuiInset = true,
}, playerGui)

new("Frame", {
    Size = UDim2.fromScale(1, 1),
    BackgroundColor3 = Color3.fromRGB(0, 0, 0),
    BackgroundTransparency = 0.5,
    BorderSizePixel = 0,
}, gui)

local panel = new("Frame", {
    AnchorPoint = Vector2.new(0.5, 0.5),
    Position = UDim2.fromScale(0.5, 0.5),
    Size = UDim2.fromOffset(panelWidth * 0.94, panelHeight * 0.94),
    BackgroundColor3 = C.panel,
    BorderSizePixel = 0,
    ClipsDescendants = true,
}, gui)
corner(panel, 16)
stroke(panel, C.line, 0.15)
new("UIGradient", {
    Rotation = 90,
    Color = ColorSequence.new({
        ColorSequenceKeypoint.new(0, C.panelHi),
        ColorSequenceKeypoint.new(1, C.panel),
    }),
}, panel)

TweenService:Create(
    panel,
    TweenInfo.new(0.18, Enum.EasingStyle.Quad, Enum.EasingDirection.Out),
    { Size = UDim2.fromOffset(panelWidth, panelHeight) }
):Play()

local accentBar = new("Frame", {
    Size = UDim2.new(1, 0, 0, 3),
    BackgroundColor3 = C.accent,
    BorderSizePixel = 0,
}, panel)
new("UIGradient", {
    Color = ColorSequence.new(C.accent, C.accent2),
}, accentBar)

-- Header (drag handle) ------------------------------------------------------
local header = new("Frame", {
    Position = UDim2.fromOffset(24, 20),
    Size = UDim2.new(1, -48, 0, 46),
    BackgroundTransparency = 1,
    Active = true,
}, panel)

local logo = new("Frame", {
    Size = UDim2.fromOffset(38, 38),
    BackgroundColor3 = C.accent,
    BorderSizePixel = 0,
}, header)
corner(logo, 11)
new("UIGradient", {
    Rotation = 45,
    Color = ColorSequence.new(C.accent, C.accent2),
}, logo)
label({
    Size = UDim2.fromScale(1, 1),
    Font = Enum.Font.GothamBold,
    Text = "A",
    TextSize = 19,
    TextColor3 = Color3.fromRGB(255, 255, 255),
}, logo)

label({
    Position = UDim2.fromOffset(50, 0),
    Size = UDim2.new(1, -50, 0, 21),
    Font = Enum.Font.GothamBold,
    Text = "ASYNC KEY SYSTEM",
    TextSize = 17,
    TextColor3 = C.text,
    TextXAlignment = Enum.TextXAlignment.Left,
}, header)

label({
    Position = UDim2.fromOffset(50, 21),
    Size = UDim2.new(1, -50, 0, 17),
    Font = Enum.Font.Gotham,
    Text = "Nhập key · " .. accountName,
    TextSize = 11,
    TextColor3 = C.muted,
    TextXAlignment = Enum.TextXAlignment.Left,
}, header)

-- Drag (chuột + cảm ứng) ----------------------------------------------------
local closed = false
local connections = {}

do
    local dragging = false
    local dragStart
    local startPos

    table.insert(connections, header.InputBegan:Connect(function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1
            or input.UserInputType == Enum.UserInputType.Touch then
            dragging = true
            dragStart = input.Position
            startPos = panel.Position
        end
    end))

    table.insert(connections, UserInputService.InputChanged:Connect(function(input)
        if not dragging then
            return
        end
        if input.UserInputType == Enum.UserInputType.MouseMovement
            or input.UserInputType == Enum.UserInputType.Touch then
            local delta = input.Position - dragStart
            panel.Position = UDim2.new(
                startPos.X.Scale, startPos.X.Offset + delta.X,
                startPos.Y.Scale, startPos.Y.Offset + delta.Y
            )
        end
    end))

    table.insert(connections, UserInputService.InputEnded:Connect(function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1
            or input.UserInputType == Enum.UserInputType.Touch then
            dragging = false
        end
    end))
end

-- Key input -----------------------------------------------------------------
label({
    Position = UDim2.fromOffset(24, 78),
    Size = UDim2.new(1, -48, 0, 16),
    Font = Enum.Font.GothamBold,
    Text = "KEY CỦA BẠN",
    TextSize = 10,
    TextColor3 = C.muted,
    TextXAlignment = Enum.TextXAlignment.Left,
}, panel)

local keyBox = new("TextBox", {
    Position = UDim2.fromOffset(24, 98),
    Size = UDim2.new(1, -48, 0, 46),
    BackgroundColor3 = C.field,
    BorderSizePixel = 0,
    Font = Enum.Font.GothamMedium,
    PlaceholderText = "ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY",
    PlaceholderColor3 = Color3.fromRGB(86, 91, 114),
    Text = readSavedKey(),
    TextColor3 = C.text,
    TextSize = 13,
    TextXAlignment = Enum.TextXAlignment.Left,
    ClearTextOnFocus = false,
}, panel)
corner(keyBox, 10)
stroke(keyBox, C.line)
new("UIPadding", {
    PaddingLeft = UDim.new(0, 14),
    PaddingRight = UDim.new(0, 14),
}, keyBox)

local status = label({
    Position = UDim2.fromOffset(24, 150),
    Size = UDim2.new(1, -48, 0, 30),
    Font = Enum.Font.Gotham,
    Text = "",
    TextColor3 = C.muted,
    TextSize = 11,
    TextWrapped = true,
    TextXAlignment = Enum.TextXAlignment.Left,
    TextYAlignment = Enum.TextYAlignment.Top,
}, panel)

-- status phải tồn tại trước khi setStatus được gọi.
local function setStatus(text, color)
    status.Text = text
    status.TextColor3 = color or C.muted
end

-- Buttons -------------------------------------------------------------------
local verifyBtn = new("TextButton", {
    Position = UDim2.fromOffset(24, 186),
    Size = UDim2.new(1, -48, 0, 44),
    BackgroundColor3 = C.accent,
    BorderSizePixel = 0,
    Font = Enum.Font.GothamBold,
    Text = "XÁC MINH KEY",
    TextColor3 = Color3.fromRGB(255, 255, 255),
    TextSize = 13,
    AutoButtonColor = true,
}, panel)
corner(verifyBtn, 10)

verifyBtn.MouseEnter:Connect(function()
    TweenService:Create(verifyBtn, TweenInfo.new(0.15), { BackgroundColor3 = C.accentHi }):Play()
end)
verifyBtn.MouseLeave:Connect(function()
    TweenService:Create(verifyBtn, TweenInfo.new(0.15), { BackgroundColor3 = C.accent }):Play()
end)

local cancelBtn = new("TextButton", {
    Position = UDim2.fromOffset(24, 236),
    Size = UDim2.new(1, -48, 0, 30),
    BackgroundTransparency = 1,
    BorderSizePixel = 0,
    Font = Enum.Font.GothamMedium,
    Text = "HỦY BỎ",
    TextColor3 = C.muted,
    TextSize = 11,
}, panel)
cancelBtn.MouseEnter:Connect(function()
    cancelBtn.TextColor3 = C.text
end)
cancelBtn.MouseLeave:Connect(function()
    cancelBtn.TextColor3 = C.muted
end)

label({
    Position = UDim2.new(0, 24, 1, -18),
    Size = UDim2.new(1, -48, 0, 10),
    Font = Enum.Font.Gotham,
    Text = "Async Key System",
    TextSize = 9,
    TextColor3 = Color3.fromRGB(70, 75, 95),
    TextXAlignment = Enum.TextXAlignment.Right,
}, panel)

-- ===========================================================================
-- Verify + load
-- ===========================================================================
local function closeGui()
    if closed then
        return
    end
    closed = true
    for _, connection in ipairs(connections) do
        if connection.Connected then
            connection:Disconnect()
        end
    end
    gui:Destroy()
end

local busy = false

local function verify()
    if busy or closed then
        return
    end

    local key = keyBox.Text:gsub("%s+", ""):upper()
    if key == "" then
        setStatus("Vui lòng nhập key.", C.red)
        return
    end
    if type(loadstring) ~= "function" then
        setStatus("Executor này không hỗ trợ loadstring.", C.red)
        return
    end

    busy = true
    verifyBtn.Text = "ĐANG XÁC MINH..."
    verifyBtn.AutoButtonColor = false
    setStatus("Đang kiểm tra key...", C.muted)

    task.spawn(function()
        local data, err = validateKey(key)

        if closed then
            return
        end
        busy = false
        verifyBtn.Text = "XÁC MINH KEY"
        verifyBtn.AutoButtonColor = true

        if not data then
            setStatus(err or "Lỗi kết nối.", C.red)
            return
        end
        if not data.valid then
            setStatus(data.message or "Key không hợp lệ.", C.red)
            return
        end

        setStatus("Key hợp lệ! Đang tải script...", C.green)
        saveKey(key)
        task.wait(0.35)
        if closed then
            return
        end

        local scriptText = fetchScript(key)
        if closed then
            return
        end
        if type(scriptText) ~= "string" or scriptText == "" then
            setStatus("Không tải được script từ server.", C.red)
            return
        end
        if scriptText:match("^error%(") then
            setStatus("Key không còn hợp lệ. Thử lại.", C.red)
            return
        end

        closeGui()

        local chunk, compileErr = loadstring(scriptText)
        if not chunk then
            warn("[Async Key System] Lỗi compile script: " .. tostring(compileErr))
            return
        end
        local runOk, runErr = pcall(chunk)
        if not runOk then
            warn("[Async Key System] Script lỗi: " .. tostring(runErr))
        end
    end)
end

verifyBtn.MouseButton1Click:Connect(verify)
cancelBtn.MouseButton1Click:Connect(function()
    closeGui()
end)
keyBox.FocusLost:Connect(function(enterPressed)
    if enterPressed then
        verify()
    end
end)
