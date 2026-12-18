-- Reads PlayStation controller battery straight from HID (Windows, LuaJIT FFI).
--
-- Why: over Bluetooth a DualSense / DualShock 4 starts in a "simple" report mode that carries
-- no battery data. Until something switches it to the full mode, Steam has nothing to report
-- and keeps a placeholder (100%). Reading the calibration feature report switches the pad to
-- the full mode (this is what Steam, SDL and games do); after that every input report has
-- the battery status. The pad stays in that mode until it's turned off.
--
-- Report layouts follow the Linux hid-playstation driver.

local M = {}

local ok_ffi, ffi = pcall(require, "ffi")
if not ok_ffi or ffi.os ~= "Windows" then
    M.available = false
    M.reason = ok_ffi and ("unsupported OS: " .. ffi.os) or "LuaJIT FFI not available"
    function M.read() return {} end
    return M
end

ffi.cdef [[
typedef struct { uint32_t Data1; uint16_t Data2, Data3; uint8_t Data4[8]; } CBH_GUID;
typedef struct { uint32_t cbSize; CBH_GUID InterfaceClassGuid; uint32_t Flags; uintptr_t Reserved; } CBH_SP_DEVICE_INTERFACE_DATA;
typedef struct { uint32_t Size; uint16_t VendorID, ProductID, VersionNumber; } CBH_HIDD_ATTRIBUTES;
typedef struct { uintptr_t Internal, InternalHigh; uint32_t Offset, OffsetHigh; void *hEvent; } CBH_OVERLAPPED;

void *SetupDiGetClassDevsA(const CBH_GUID *g, const char *e, void *w, uint32_t f);
int SetupDiEnumDeviceInterfaces(void *s, void *d, const CBH_GUID *g, uint32_t i, CBH_SP_DEVICE_INTERFACE_DATA *data);
int SetupDiGetDeviceInterfaceDetailA(void *s, CBH_SP_DEVICE_INTERFACE_DATA *d, void *detail, uint32_t size, uint32_t *req, void *info);
int SetupDiDestroyDeviceInfoList(void *s);

void HidD_GetHidGuid(CBH_GUID *g);
int HidD_GetAttributes(void *h, CBH_HIDD_ATTRIBUTES *a);
int HidD_GetSerialNumberString(void *h, void *buf, uint32_t len);
int HidD_GetFeature(void *h, void *buf, uint32_t len);
int HidD_GetPreparsedData(void *h, void **pp);
int HidD_FreePreparsedData(void *pp);
int32_t HidP_GetCaps(void *pp, void *caps);

void *CreateFileA(const char *n, uint32_t access, uint32_t share, void *sa, uint32_t disp, uint32_t flags, void *t);
int CloseHandle(void *h);
int ReadFile(void *h, void *buf, uint32_t len, uint32_t *read, CBH_OVERLAPPED *ov);
int GetOverlappedResult(void *h, CBH_OVERLAPPED *ov, uint32_t *n, int wait);
uint32_t WaitForSingleObject(void *h, uint32_t ms);
void *CreateEventA(void *sa, int manual, int initial, const char *name);
int CancelIo(void *h);
uint32_t GetLastError(void);
]]

local ok_libs, setupapi, hid = pcall(function() return ffi.load("setupapi"), ffi.load("hid") end)
if not ok_libs then
    M.available = false
    M.reason = "cannot load setupapi/hid: " .. tostring(setupapi)
    function M.read() return {} end
    return M
end
local k32 = ffi.C
local bit = require("bit")

M.available = true

local INVALID = ffi.cast("void *", -1)
local GENERIC_READ, GENERIC_WRITE = 0x80000000, 0x40000000
local FILE_SHARE_RW = 0x3
local OPEN_EXISTING = 3
local FILE_FLAG_OVERLAPPED = 0x40000000
local DIGCF_PRESENT_INTERFACE = 0x12
local BT_HID_SERVICE = "{00001124-0000-1000-8000-00805f9b34fb}"

local SONY = 0x054C
-- product id -> family
local PRODUCTS = {
    [0x0CE6] = "ds5", -- DualSense
    [0x0DF2] = "ds5", -- DualSense Edge
    [0x05C4] = "ds4", -- DualShock 4 (v1)
    [0x09CC] = "ds4", -- DualShock 4 (v2)
}

local function enum_paths()
    local guid = ffi.new("CBH_GUID")
    hid.HidD_GetHidGuid(guid)
    local set = setupapi.SetupDiGetClassDevsA(guid, nil, nil, DIGCF_PRESENT_INTERFACE)
    local paths = {}
    if set == INVALID or set == nil then return paths end
    local i = 0
    while true do
        local d = ffi.new("CBH_SP_DEVICE_INTERFACE_DATA")
        d.cbSize = ffi.sizeof(d)
        if setupapi.SetupDiEnumDeviceInterfaces(set, nil, guid, i, d) == 0 then break end
        i = i + 1
        local req = ffi.new("uint32_t[1]")
        setupapi.SetupDiGetDeviceInterfaceDetailA(set, d, nil, 0, req, nil)
        if req[0] > 0 and req[0] < 4096 then
            local buf = ffi.new("uint8_t[?]", req[0] + 8)
            ffi.cast("uint32_t *", buf)[0] = ffi.abi("64bit") and 8 or 5
            if setupapi.SetupDiGetDeviceInterfaceDetailA(set, d, buf, req[0], nil, nil) ~= 0 then
                local path = ffi.string(buf + 4)
                -- only Sony devices: "vid_054c" over USB, "..._vid&0002054c_..." over Bluetooth
                if path:lower():find("054c", 1, true) then paths[#paths + 1] = path end
            end
        end
    end
    setupapi.SetupDiDestroyDeviceInfoList(set)
    return paths
end

local function wide_to_ascii(buf, max_chars)
    local p = ffi.cast("uint16_t *", buf)
    local out = {}
    for j = 0, max_chars - 1 do
        local c = p[j]
        if c == 0 then break end
        out[#out + 1] = (c < 128) and string.char(c) or "?"
    end
    return table.concat(out)
end

local function input_len(h)
    local pp = ffi.new("void *[1]")
    if hid.HidD_GetPreparsedData(h, pp) == 0 then return 0 end
    local caps = ffi.new("uint16_t[32]") -- HIDP_CAPS: Usage, UsagePage, InputReportByteLength, ...
    hid.HidP_GetCaps(pp[0], caps)
    hid.HidD_FreePreparsedData(pp[0])
    return caps[2]
end

-- Read one input report with a timeout. Returns a Lua string or nil.
local function read_report(h, len, timeout_ms)
    local buf = ffi.new("uint8_t[?]", len)
    local ov = ffi.new("CBH_OVERLAPPED")
    ov.hEvent = k32.CreateEventA(nil, 1, 0, nil)
    if ov.hEvent == nil then return nil end
    local n = ffi.new("uint32_t[1]")
    local result
    local started = k32.ReadFile(h, buf, len, nil, ov)
    -- 0 with ERROR_IO_PENDING (997) is the normal path for overlapped reads; anything else is a failure
    if started == 0 and k32.GetLastError() ~= 997 then
        k32.CloseHandle(ov.hEvent)
        return nil
    end
    if started ~= 0 or k32.WaitForSingleObject(ov.hEvent, timeout_ms) == 0 then
        if k32.GetOverlappedResult(h, ov, n, 0) ~= 0 and n[0] > 0 then
            result = ffi.string(buf, n[0])
        end
    else
        k32.CancelIo(h)
        k32.GetOverlappedResult(h, ov, n, 1) -- let the cancelled read finish before freeing buf
    end
    k32.CloseHandle(ov.hEvent)
    return result
end

-- Switch a Bluetooth pad from the simple to the full report mode.
local function request_full_mode(h, family)
    local id, len = 0x05, 41 -- DualSense: calibration feature report
    if family == "ds4" then id, len = 0x02, 37 end -- DualShock 4: calibration feature report
    local buf = ffi.new("uint8_t[?]", 64)
    buf[0] = id
    return hid.HidD_GetFeature(h, buf, len) ~= 0
end

local function byte(s, i) return s:byte(i + 1) end -- 0-based access

-- Over USB HID gives no serial; the pad's Bluetooth MAC (what Steam's serial is built from)
-- is in a feature report: DualSense 0x09, DualShock 4 0x12, bytes 1..6, least significant first.
local function usb_mac(h, family)
    local id, len = 0x09, 20
    if family == "ds4" then id, len = 0x12, 16 end
    local buf = ffi.new("uint8_t[?]", 64)
    buf[0] = id
    if hid.HidD_GetFeature(h, buf, len) == 0 then return "" end
    local parts = {}
    for j = 6, 1, -1 do parts[#parts + 1] = string.format("%02x", buf[j]) end
    local mac = table.concat(parts)
    if mac == "000000000000" then return "" end
    return mac
end

-- Returns level (0..100), charging, full, plugged, raw status hex, or nil if the report has
-- no battery data. "plugged": the pad reports external power even though its charge state
-- still says "discharging" (seen on a fully drained DualSense right after plugging it in).
local function parse(family, bt, rep)
    local id = byte(rep, 0)
    if family == "ds5" then
        local base
        if bt and id == 0x31 then base = 2 elseif not bt and id == 0x01 then base = 1 else return nil end
        if #rep <= base + 52 then return nil end
        local status = byte(rep, base + 52)
        local status1 = byte(rep, base + 53) or 0
        local raw = string.format("%02x %02x", status, status1)
        local cap, state = status % 16, math.floor(status / 16)
        -- status[1]: bit 3 USB data, bit 4 USB power, bit 5 set while on a charger (undocumented)
        local plugged = bit.band(status1, 0x30) ~= 0
        if state == 0x0 then return math.min(cap * 10 + 5, 100), false, false, plugged, raw end
        if state == 0x1 then return math.min(cap * 10 + 5, 100), true, false, true, raw end
        if state == 0x2 then return 100, false, true, true, raw end
        return nil -- 0xA/0xB: voltage or temperature error, 0xF: unknown
    else
        local base
        if bt and id == 0x11 then base = 3 elseif not bt and id == 0x01 then base = 1 else return nil end
        if #rep <= base + 29 then return nil end
        local status = byte(rep, base + 29)
        local raw = string.format("%02x", status)
        local cap = status % 16
        local cable = math.floor(status / 16) % 2 == 1
        if cable then
            if cap < 10 then return cap * 10 + 5, true, false, true, raw end
            if cap <= 11 then return 100, false, true, true, raw end
            return nil
        end
        return (cap < 10) and (cap * 10 + 5) or 100, false, false, false, raw
    end
end

local function is_simple_mode(family, bt, rep)
    return bt and byte(rep, 0) == 0x01 -- both families use report 0x01 for the simple BT mode
end

--- Read every connected PlayStation pad.
---@param wake boolean switch Bluetooth pads in simple mode to the full mode
---@return table[] list of { serial, family, bt, level?, charging?, full?, mode }
function M.read(wake)
    local out = {}
    for _, path in ipairs(enum_paths()) do
        local h = k32.CreateFileA(path, GENERIC_READ + GENERIC_WRITE, FILE_SHARE_RW, nil, OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED, nil)
        if h == INVALID then
            -- some collections refuse write access; reading is all we need for the battery
            h = k32.CreateFileA(path, GENERIC_READ, FILE_SHARE_RW, nil, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nil)
        end
        if h ~= INVALID and h ~= nil then
            local attr = ffi.new("CBH_HIDD_ATTRIBUTES")
            attr.Size = ffi.sizeof(attr)
            local family = (hid.HidD_GetAttributes(h, attr) ~= 0 and attr.VendorID == SONY) and PRODUCTS[attr.ProductID]
            local len = family and input_len(h) or 0
            if family and len > 0 then
                local sbuf = ffi.new("uint8_t[256]")
                local serial = hid.HidD_GetSerialNumberString(h, sbuf, 256) ~= 0 and wide_to_ascii(sbuf, 127) or ""
                local bt = path:lower():find(BT_HID_SERVICE, 1, true) ~= nil
                if serial == "" and not bt then serial = usb_mac(h, family) end
                local entry = { serial = serial:lower(), family = family, bt = bt, mode = "none" }
                local rep = read_report(h, len, 250)
                if rep and is_simple_mode(family, bt, rep) then
                    entry.mode = "simple"
                    if wake and request_full_mode(h, family) then
                        entry.woke = true
                        -- the next few reports may still be in the old format
                        for _ = 1, 4 do
                            rep = read_report(h, len, 250)
                            if not rep or not is_simple_mode(family, bt, rep) then break end
                        end
                    end
                end
                if rep then
                    local level, charging, full, plugged, raw = parse(family, bt, rep)
                    if level then
                        entry.mode = "full"
                        entry.level, entry.charging, entry.full = level, charging, full
                        entry.plugged, entry.raw = plugged, raw
                    end
                end
                out[#out + 1] = entry
            end
            k32.CloseHandle(h)
        end
    end
    return out
end

return M
