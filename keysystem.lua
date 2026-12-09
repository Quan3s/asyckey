--[[
    Async Key System - Roblox Loader
    ---------------------------------
    Sửa API_URL bên dưới thành URL server keysystem của bạn.

    EMBEDDED_SCRIPT:
      - nil: sau khi key hợp lệ, loader tải script gắn với key từ API.
      - có nội dung: chạy script đó sau khi key hợp lệ (do admin panel sinh ra).

    Yêu cầu: executor hỗ trợ loadstring + game:HttpGet.
]]

local API_URL = "https://your-app.up.railway.app"
local EMBEDDED_SCRIPT = nil

-- ===========================================================================
-- Services
-- ===========================================================================
local Players = game:GetService("Players")
local HttpService = game:GetService("HttpService")
local UserInputService = game:GetService("UserInputService")
local TweenService = game:GetService("TweenService")

local player = Players.LocalPlayer
local playerGui = player:WaitForChild("PlayerGui")
local accountName = player.Name

local existing = playerGui:FindFirstChild("AsyncKeySystem")
if existing then
    existing:Destroy()
end

-- ===========================================================================
-- Palette + helpers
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

local function setStatus(text, color)
    status.Text = text
    status.TextColor3 = color or C.muted
end

local function urlEncode(text)
    return (tostring(text):gsub("([^%w%-%._~])", function(char)
        return string.format("%%%02X", string.byte(char))
    end))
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
do
    local dragging = false
    local dragStart
    local startPos

    header.InputBegan:Connect(function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1
            or input.UserInputType == Enum.UserInputType.Touch then
            dragging = true
            dragStart = input.Position
            startPos = panel.Position
        end
    end)

    UserInputService.InputChanged:Connect(function(input)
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
    end)

    UserInputService.InputEnded:Connect(function(input)
        if input.UserInputType == Enum.UserInputType.MouseButton1
            or input.UserInputType == Enum.UserInputType.Touch then
            dragging = false
        end
    end)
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
    Text = "",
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
local closed = false

local function closeGui()
    if closed then
        return
    end
    closed = true
    gui:Destroy()
end

local busy = false

local function verify()
    if busy then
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
        local ok, body = pcall(
            game.HttpGet,
            game,
            API_URL .. "/api/validate?key=" .. urlEncode(key) .. "&account=" .. urlEncode(accountName)
        )

        local data
        if ok then
            local decodeOk, decoded = pcall(function()
                return HttpService:JSONDecode(body)
            end)
            if decodeOk then
                data = decoded
            end
        end

        busy = false
        verifyBtn.Text = "XÁC MINH KEY"
        verifyBtn.AutoButtonColor = true

        if not data then
            if ok then
                setStatus("Server trả về dữ liệu không hợp lệ.", C.red)
            else
                setStatus("Không kết nối được server keysystem.", C.red)
            end
            return
        end
        if not data.valid then
            setStatus(data.message or "Key không hợp lệ.", C.red)
            return
        end

        setStatus("Key hợp lệ! Đang tải script...", C.green)
        task.wait(0.35)

        local scriptText = EMBEDDED_SCRIPT or data.script
        if type(scriptText) ~= "string" or scriptText == "" then
            setStatus("Key hợp lệ nhưng chưa có script được gán.", C.amber)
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
cancelBtn.MouseButton1Click:Connect(closeGui)
keyBox.FocusLost:Connect(function(enterPressed)
    if enterPressed then
        verify()
    end
end)
