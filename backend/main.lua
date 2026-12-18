local logger     = require("logger")
local millennium = require("millennium")
local utils      = require("utils")

-- Battery change journal: <Steam>/logs/controller_battery.txt.
-- The frontend sends one line per change in Steam's controller data; it's meant for
-- figuring out odd jumps in the reported charge.
local LOG_MAX_BYTES = 512 * 1024

local function log_path()
    return millennium.steam_path() .. "/logs/controller_battery.txt"
end

---@ffi
---@param line string
---@return boolean
function cbh_log(line)
    local ok = utils.append_file(log_path(), tostring(line) .. "\n")
    return ok == true
end

-- Tiny JSON encoder (Millennium's Lua has no JSON module): strings, numbers, booleans, arrays, flat objects.
local function json(v)
    local t = type(v)
    if t == "string" then
        return '"' .. v:gsub('[%c"\\]', function(c) return string.format("\\u%04x", c:byte()) end) .. '"'
    elseif t == "number" then
        return (v ~= v or v == math.huge or v == -math.huge) and "null" or tostring(v)
    elseif t == "boolean" then
        return tostring(v)
    elseif t == "table" then
        if #v > 0 or next(v) == nil then
            local parts = {}
            for i = 1, #v do parts[i] = json(v[i]) end
            return "[" .. table.concat(parts, ",") .. "]"
        end
        local parts = {}
        for k, x in pairs(v) do parts[#parts + 1] = json(tostring(k)) .. ":" .. json(x) end
        return "{" .. table.concat(parts, ",") .. "}"
    end
    return "null"
end

local ok_hid, padhid = pcall(require, "padhid")
if not ok_hid then
    logger:warn("HID reader failed to load: " .. tostring(padhid))
    padhid = { available = false, reason = tostring(padhid), read = function() return {} end }
end

---@ffi
--- Battery of connected PlayStation pads read straight from HID, as a JSON string:
--- { available, reason?, pads = [{ serial, family, bt, mode, level?, charging?, full?, woke? }] }
---@param wake boolean switch Bluetooth pads still in the simple report mode to the full mode
---@return string
function cbh_hid(wake)
    local ok, pads = pcall(padhid.read, wake == true)
    if not ok then
        return json({ available = false, reason = tostring(pads), pads = {} })
    end
    return json({ available = padhid.available, reason = padhid.reason, pads = pads })
end

local function on_load()
    logger:info("Controller Battery loaded, Millennium " .. millennium.version())
    -- keep the journal small: start over once it grows past the limit
    local path = log_path()
    local fs = require("fs")
    if fs.exists(path) and fs.file_size(path) > LOG_MAX_BYTES then
        utils.write_file(path, "")
    end
    millennium.ready()
end

local function on_unload()
    logger:info("Controller Battery unloaded")
end

local function on_frontend_loaded()
end

return {
    on_load = on_load,
    on_unload = on_unload,
    on_frontend_loaded = on_frontend_loaded,
}
