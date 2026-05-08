local logger = require("logger")
local socketutil = require("socketutil")

local ShelfSyncClient = {
    base_url = nil,
    api_key = nil,
}

function ShelfSyncClient:new(o)
    o = o or {}
    setmetatable(o, self)
    self.__index = self
    return o
end

function ShelfSyncClient:_request(method, path, body_table)
    local http = require("socket.http")
    local ltn12 = require("ltn12")
    local socket = require("socket")

    local url = self.base_url .. path
    local body_json = nil
    if body_table then
        local ok, encoded = pcall(require("json").encode, body_table)
        if ok then
            body_json = encoded
        else
            logger.warn("ShelfSyncClient: JSON encode error:", encoded)
        end
    end

    local sink = {}
    local headers = {
        ["Authorization"] = "Bearer " .. self.api_key,
        ["Content-Type"] = "application/json",
        ["Accept"] = "application/json",
    }

    local request = {
        url = url,
        method = method,
        headers = headers,
        sink = ltn12.sink.table(sink),
    }

    if body_json then
        request.source = ltn12.source.string(body_json)
    end

    socketutil:set_timeout(5, 10)
    local ok, code_or_err, resp_headers, status = pcall(function()
        return socket.skip(1, http.request(request))
    end)
    socketutil:reset_timeout()

    if not ok or resp_headers == nil then
        logger.dbg("ShelfSyncClient: network error:", code_or_err, status)
        return 0, {}
    end

    local response_body = table.concat(sink)
    local decoded = {}
    pcall(function()
        decoded = require("json").decode(response_body)
    end)

    return code_or_err, decoded
end

function ShelfSyncClient:push_progress(hash, metadata, progress, percentage, force)
    local payload = {
        hash = hash,
        metadata = metadata,
        progress = tostring(progress),
        percentage = percentage,
    }

    local path = "/sync/progress"
    if force then
        path = path .. "?force=true"
    end

    return self:_request("PUT", path, payload)
end

function ShelfSyncClient:pull_progress(hash)
    return self:_request("GET", "/sync/progress/" .. hash)
end

function ShelfSyncClient:pull_progress_by_metadata(hash, metadata)
    return self:_request("POST", "/sync/progress/pull", {
        hash = hash,
        metadata = metadata,
    })
end

return ShelfSyncClient
