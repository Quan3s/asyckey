--[[
    Async Key System - Roblox Loader
    ---------------------------------
    Dán URL server của bạn vào API_URL (không có dấu "/" ở cuối).

    Cách hoạt động:
      1. Hiện hộp thoại nhập key.
      2. Gọi GET /api/validate?key=... để xác minh.
      3. Nếu key hợp lệ, chạy script mà admin đã gán cho key đó.

    Yêu cầu: executor hỗ trợ loadstring + game:HttpGet.
]]

local API_URL = "https://your-app.up.railway.app"

local Players = game:GetService("Players")
local HttpService = game:GetService("HttpService")
local UserInputService = game:GetService("UserInputService")

local player = Players.LocalPlayer
local playerGui = player:WaitForChild("PlayerGui")

-- Tránh mở trùng 2 cửa sổ
local existing = playerGui:FindFirstChild("AsyncKeySystem")
if existing then
    existing:Destroy()
end

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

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

local function urlEncode(text)
    return (tostring(text):gsub("([^%w%-%._~])", function(char)
        return string.format("%%%02X", string.byte(char))
    end))
end

local function fetchJson(path)
    local ok, body = pcall(game.HttpGet, game, API_URL .. path)
    if not ok then
        return nil, "Không kết nối được server keysystem."
    end
    local decoded
    local decodeOk = pcall(function()
        decoded = HttpService:JSONDecode(body)
    end)
    if not decodeOk then
        return nil, "Server trả về dữ liệu không hợp lệ."
    end
    return decoded
end

-- ---------------------------------------------------------------------------
-- GUI
-- ---------------------------------------------------------------------------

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
    BackgroundTransparency = 0.45,
    BorderSizePixel = 0,
}, gui)

local panel = new("Frame", {
    AnchorPoint = Vector2.new(0.5, 0.5),
    Position = UDim2.fromScale(0.5, 0.5),
    Size = UDim2.fromOffset(430, 268),
    BackgroundColor3 = Color3.fromRGB(17, 19, 28),
    BorderSizePixel = 0,
}, gui)
new("UICorner", { CornerRadius = UDim.new(0, 16) }, panel)
new("UIStroke", { Color = Color3.fromRGB(44, 48, 68), Thickness = 1 }, panel)

local title = new("TextLabel", {
    BackgroundTransparency = 1,
    Position = UDim2.fromOffset(26, 20),
    Size = UDim2.new(1, -70, 0, 28),
    Font = Enum.Font.GothamBold,
    Text = "ASYNC KEY SYSTEM",
    TextSize = 20,
    TextColor3 = Color3.fromRGB(238, 240, 247),
    TextXAlignment = Enum.TextXAlignment.Left,
}, panel)

new("TextLabel", {
    BackgroundTransparency = 1,
    Position = UDim2.fromOffset(26, 50),
    Size = UDim2.new(1, -52, 0, 20),
    Font = Enum.Font.Gotham,
    Text = "Nhập key để tải script được gán.",
    TextSize = 13,
    TextColor3 = Color3.fromRGB(139, 144, 166),
    TextXAlignment = Enum.TextXAlignment.Left,
}, panel)

local keyBox = new("TextBox", {
    Position = UDim2.fromOffset(26, 86),
    Size = UDim2.new(1, -52, 0, 44),
    BackgroundColor3 = Color3.fromRGB(11, 13, 21),
    BorderSizePixel = 0,
    Font = Enum.Font.GothamMedium,
    PlaceholderText = "ASYNCTAS-XXXXXXX-XXXXXXXXX-YYYYYYY",
    PlaceholderColor3 = Color3.fromRGB(86, 91, 114),
    Text = "",
    TextColor3 = Color3.fromRGB(238, 240, 247),
    TextSize = 14,
    TextXAlignment = Enum.TextXAlignment.Left,
    ClearTextOnFocus = false,
}, panel)
new("UICorner", { CornerRadius = UDim.new(0, 10) }, keyBox)
new("UIStroke", { Color = Color3.fromRGB(38, 42, 61), Thickness = 1 }, keyBox)
new("UIPadding", {
    PaddingLeft = UDim.new(0, 14),
    PaddingRight = UDim.new(0, 14),
}, keyBox)

local submit = new("TextButton", {
    Position = UDim2.fromOffset(26, 142),
    Size = UDim2.new(1, -52, 0, 42),
    BackgroundColor3 = Color3.fromRGB(108, 123, 255),
    BorderSizePixel = 0,
    Font = Enum.Font.GothamBold,
    Text = "XÁC MINH KEY",
    TextColor3 = Color3.fromRGB(255, 255, 255),
    TextSize = 14,
}, panel)
new("UICorner", { CornerRadius = UDim.new(0, 10) }, submit)

local status = new("TextLabel", {
    Position = UDim2.fromOffset(26, 196),
    Size = UDim2.new(1, -52, 0, 46),
    BackgroundTransparency = 1,
    Font = Enum.Font.Gotham,
    Text = "",
    TextColor3 = Color3.fromRGB(139, 144, 166),
    TextSize = 12,
    TextWrapped = true,
    TextXAlignment = Enum.TextXAlignment.Left,
    TextYAlignment = Enum.TextYAlignment.Top,
}, panel)

local close = new("TextButton", {
    AnchorPoint = Vector2.new(1, 0),
    Position = UDim2.new(1, -18, 0, 18),
    Size = UDim2.fromOffset(28, 28),
    BackgroundColor3 = Color3.fromRGB(28, 31, 42),
    BorderSizePixel = 0,
    Font = Enum.Font.GothamBold,
    Text = "×",
    TextColor3 = Color3.fromRGB(139, 144, 166),
    TextSize = 16,
}, panel)
new("UICorner", { CornerRadius = UDim.new(0, 8) }, close)
close.MouseButton1Click:Connect(function()
    gui:Destroy()
end)

-- Kéo cửa sổ bằng thanh tiêu đề
do
    local dragging = false
    local dragStart, startPos
    title.InputBegan:Connect(function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1
            or input.UserInputType == Enum.UserInputType.Touch then
            dragging = true
            dragStart = input.Position
            startPos = panel.Position
        end
    end)
    UserInputService.InputChanged:Connect(function(input)
        if not dragging then return end
        if input.UserInputType == Enum.UserInputType.MouseMovement
            or input.UserInputType == Enum.UserInputType.Touch then
            local delta = input.Position - dragStart
            panel.Position = UDim2.new(
                startPos.X.Scale, startPos.X.Offset + delta.X,
                startPos.Y.Scale, startPos.Y.Offset + delta.Y
            )
        end
    end)
    UserInputService.InputEnded:Connect(function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1
            or input.UserInputType == Enum.UserInputType.Touch then
            dragging = false
        end
    end)
end

-- ---------------------------------------------------------------------------
-- Verify
-- ---------------------------------------------------------------------------

local busy = false

local function verify()
    if busy then return end

    local key = keyBox.Text:gsub("%s+", ""):upper()
    if key == "" then
        status.TextColor3 = Color3.fromRGB(255, 95, 109)
        status.Text = "Vui lòng nhập key."
        return
    end
    if type(loadstring) ~= "function" then
        status.TextColor3 = Color3.fromRGB(255, 95, 109)
        status.Text = "Executor này không hỗ trợ loadstring."
        return
    end

    busy = true
    submit.Text = "ĐANG KIỂM TRA..."
    status.TextColor3 = Color3.fromRGB(139, 144, 166)
    status.Text = "Đang xác minh key..."

    task.spawn(function()
        local data, err = fetchJson("/api/validate?key=" .. urlEncode(key))

        busy = false
        submit.Text = "XÁC MINH KEY"

        if not data then
            status.TextColor3 = Color3.fromRGB(255, 95, 109)
            status.Text = err or "Lỗi kết nối."
            return
        end
        if not data.valid then
            status.TextColor3 = Color3.fromRGB(255, 95, 109)
            status.Text = data.message or "Key không hợp lệ."
            return
        end

        status.TextColor3 = Color3.fromRGB(61, 220, 151)
        status.Text = "Key hợp lệ! Đang tải script..."
        task.wait(0.4)

        local scriptText = data.script
        if type(scriptText) ~= "string" or scriptText == "" then
            status.TextColor3 = Color3.fromRGB(255, 182, 72)
            status.Text = "Key hợp lệ nhưng chưa có script được gán."
            return
        end

        gui:Destroy()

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

submit.MouseButton1Click:Connect(verify)
keyBox.FocusLost:Connect(function(enterPressed)
    if enterPressed then
        verify()
    end
end)
