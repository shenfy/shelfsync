local ConfirmBox = require("ui/widget/confirmbox")
local Device = require("device")
local InfoMessage = require("ui/widget/infomessage")
local InputDialog = require("ui/widget/inputdialog")
local Math = require("optmath")
local NetworkMgr = require("ui/network/manager")
local UIManager = require("ui/uimanager")
local WidgetContainer = require("ui/widget/container/widgetcontainer")
local logger = require("logger")
local util = require("util")
local T = require("ffi/util").template
local _ = require("gettext")

local ShelfSync = WidgetContainer:extend{
    name = "shelfsync",
    is_doc_only = true,
    title = _("ShelfSync"),
    settings = nil,
}

function ShelfSync:init()
    self.settings = G_reader_settings:readSetting("shelfsync", self.default_settings)
    self.ui.menu:registerToMainMenu(self)
end

ShelfSync.default_settings = {
    custom_server = "",
    api_key = nil,
}

function ShelfSync:addToMainMenu(menu_items)
    menu_items.shelfsync = {
        sorting_hint = "tools",
        text = _("ShelfSync"),
        sub_item_table = {
            {
                text = _("Server URL"),
                keep_menu_open = true,
                tap_input_func = function()
                    return {
                        title = _("ShelfSync server URL (https only)"),
                        input = self.settings.custom_server or "https://",
                        callback = function(input)
                            self:setCustomServer(input)
                        end,
                    }
                end,
            },
            {
                text = _("API Key"),
                keep_menu_open = true,
                callback = function()
                    local dialog
                    dialog = InputDialog:new{
                        title = _("ShelfSync API Key"),
                        input = self.settings.api_key or "",
                        input_hint = _("Enter your API key"),
                        buttons = {
                            {
                                {
                                    text = _("Cancel"),
                                    id = "close",
                                    callback = function()
                                        UIManager:close(dialog)
                                    end,
                                },
                                {
                                    text = _("OK"),
                                    is_enter_default = true,
                                    callback = function()
                                        local key = dialog:getInputText()
                                        self.settings.api_key = (key ~= "" and key) or nil
                                        UIManager:close(dialog)
                                    end,
                                },
                            },
                        },
                    }
                    UIManager:show(dialog)
                    dialog:onShowKeyboard()
                end,
            },
            {
                text = _("Push progress"),
                enabled_func = function() return self:isConfigured() end,
                callback = function()
                    self:pushProgress()
                end,
            },
            {
                text = _("Pull progress"),
                enabled_func = function() return self:isConfigured() end,
                callback = function()
                    self:pullProgress()
                end,
            },
        }
    }
end

function ShelfSync:setCustomServer(server)
    if server and server ~= "" then
        if not server:match("^https://") then
            UIManager:show(InfoMessage:new{
                text = _("Only HTTPS URLs are allowed for security."),
                timeout = 3,
            })
            return
        end
        server = server:gsub("/$", "")
    end
    self.settings.custom_server = (server ~= "" and server) or nil
end

function ShelfSync:isConfigured()
    return self.settings.custom_server and self.settings.api_key
end

function ShelfSync:getDocumentDigest()
    return self.ui.doc_settings:readSetting("partial_md5_checksum")
end

function ShelfSync:getFileName()
    local file = self.ui.document.file
    if not file then return end
    local _, file_name = util.splitFilePathName(file)
    return file_name
end

function ShelfSync:getMetadata()
    local props = self.ui.doc_props
    return {
        filename = self:getFileName(),
        title = props.display_title,
        authors = props.authors,
    }
end

function ShelfSync:getLastPercent()
    if self.ui.document.info.has_pages then
        return Math.roundPercent(self.ui.paging:getLastPercent())
    else
        return Math.roundPercent(self.ui.rolling:getLastPercent())
    end
end

function ShelfSync:getLastProgress()
    if self.ui.document.info.has_pages then
        return self.ui.paging:getLastProgress()
    else
        return self.ui.rolling:getLastProgress()
    end
end

function ShelfSync:syncToProgress(progress)
    if not progress then return end
    if self.ui.document.info.has_pages then
        self.ui:handleEvent(require("ui/event"):new("GotoPage", tonumber(progress)))
    else
        self.ui:handleEvent(require("ui/event"):new("GotoXPointer", progress, progress))
    end
end

function ShelfSync:pushProgress(force)
    if not self:isConfigured() then
        UIManager:show(InfoMessage:new{
            text = _("Please configure server URL and API key first."),
            timeout = 3,
        })
        return
    end

    if NetworkMgr:willRerunWhenOnline(function() self:pushProgress(force) end) then
        return
    end

    local digest = self:getDocumentDigest()
    if not digest then
        UIManager:show(InfoMessage:new{
            text = _("Cannot compute document hash."),
            timeout = 3,
        })
        return
    end

    local progress = self:getLastProgress()
    local percentage = self:getLastPercent()
    local metadata = self:getMetadata()

    local ShelfSyncClient = require("ShelfSyncClient")
    local client = ShelfSyncClient:new{
        base_url = self.settings.custom_server,
        api_key = self.settings.api_key,
    }

    Device:setIgnoreInput(true)
    local ok, status, body = pcall(client.push_progress, client,
        digest, metadata, progress, percentage, force)
    Device:setIgnoreInput(false)

    if not ok then
        logger.dbg("ShelfSync: push error:", status)
        UIManager:show(InfoMessage:new{
            text = _("Push failed. Check your network connection and server URL."),
            timeout = 3,
        })
        return
    end

    if status == 200 then
        UIManager:show(InfoMessage:new{
            text = _("Progress pushed successfully."),
            timeout = 3,
        })
    elseif status == 409 and body then
        local server_pct = body.server_percentage or 0
        local msg = T(_("Server has further progress (%1%). Overwrite with local %2%?"),
            Math.round(server_pct * 100), Math.round(percentage * 100))
        UIManager:show(ConfirmBox:new{
            text = msg,
            ok_callback = function()
                self:pushProgress(true)
            end,
        })
    else
        local msg = (body and body.error) or _("Unknown server error")
        UIManager:show(InfoMessage:new{
            text = T(_("Push failed: %1"), msg),
            timeout = 3,
        })
    end
end

function ShelfSync:pullProgress()
    if not self:isConfigured() then
        UIManager:show(InfoMessage:new{
            text = _("Please configure server URL and API key first."),
            timeout = 3,
        })
        return
    end

    if NetworkMgr:willRerunWhenOnline(function() self:pullProgress() end) then
        return
    end

    local digest = self:getDocumentDigest()
    if not digest then
        UIManager:show(InfoMessage:new{
            text = _("Cannot compute document hash."),
            timeout = 3,
        })
        return
    end

    local ShelfSyncClient = require("ShelfSyncClient")
    local client = ShelfSyncClient:new{
        base_url = self.settings.custom_server,
        api_key = self.settings.api_key,
    }

    Device:setIgnoreInput(true)
    local ok, status, body = pcall(client.pull_progress, client, digest)
    Device:setIgnoreInput(false)

    if not ok then
        logger.dbg("ShelfSync: pull error:", status)
        UIManager:show(InfoMessage:new{
            text = _("Pull failed. Check your network connection and server URL."),
            timeout = 3,
        })
        return
    end

    if status ~= 200 or not body then
        local msg = (body and body.error) or _("Unknown server error")
        UIManager:show(InfoMessage:new{
            text = T(_("Pull failed: %1"), msg),
            timeout = 3,
        })
        return
    end

    if type(body.percentage) ~= "number" or type(body.progress) ~= "string" then
        local metadata = self:getMetadata()
        if metadata.title and metadata.title ~= "" then
            UIManager:show(ConfirmBox:new{
                text = _("No progress found for this document's hash. Search by title and author instead?"),
                ok_callback = function()
                    self:pullByMetadata(digest, metadata)
                end,
            })
        else
            UIManager:show(InfoMessage:new{
                text = _("No progress found for this document on the server."),
                timeout = 3,
            })
        end
        return
    end

    self:applyProgress(body)
end

function ShelfSync:pullByMetadata(digest, metadata)
    local ShelfSyncClient = require("ShelfSyncClient")
    local client = ShelfSyncClient:new{
        base_url = self.settings.custom_server,
        api_key = self.settings.api_key,
    }

    Device:setIgnoreInput(true)
    local ok, status, body = pcall(client.pull_progress_by_metadata, client, digest, metadata)
    Device:setIgnoreInput(false)

    if not ok then
        logger.dbg("ShelfSync: pull-by-metadata error:", status)
        UIManager:show(InfoMessage:new{
            text = _("Pull failed. Check your network connection and server URL."),
            timeout = 3,
        })
        return
    end

    if status ~= 200 or not body then
        local msg = (body and body.error) or _("Unknown server error")
        UIManager:show(InfoMessage:new{
            text = T(_("Pull failed: %1"), msg),
            timeout = 3,
        })
        return
    end

    if type(body.percentage) ~= "number" or type(body.progress) ~= "string" then
        UIManager:show(InfoMessage:new{
            text = _("No matching book found on the server."),
            timeout = 3,
        })
        return
    end

    if body.linked then
        UIManager:show(InfoMessage:new{
            text = _("Found matching book and linked this document's hash."),
            timeout = 3,
        })
    end

    self:applyProgress(body)
end

function ShelfSync:applyProgress(body)
    local local_pct = self:getLastPercent()
    local server_pct = Math.roundPercent(body.percentage)

    if local_pct == server_pct or body.progress == self:getLastProgress() then
        UIManager:show(InfoMessage:new{
            text = _("Progress is already up to date."),
            timeout = 3,
        })
        return
    end

    if server_pct > local_pct then
        self:syncToProgress(body.progress)
    else
        UIManager:show(InfoMessage:new{
            text = _("Local progress is ahead of the server. Nothing to pull."),
            timeout = 3,
        })
    end
    end
end

return ShelfSync
