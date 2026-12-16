-- The agents comments go to, and sending to one, through this host's backend:
-- `tui.lua` (the herdr TUI's `herdr` CLI) or `hc.lua` (every nvim in a Herdr
-- app terminal). Each backend lists agents as
--   { pane_id, same_tab, kind, status, cwd, title }
-- and sends with `send(pane_id, text, submit, exec)`.
local exec_mod = require("tmr-nvim.exec")
local hc = require("tmr-nvim.hc")

local M = {}

-- The basic pieces, for a keymap or a command of the person's own (the main
-- module passes them on as `agents()` and `send()`). Which agent, and which
-- text, is the caller's decision: nothing here picks one.

-- Every agent this nvim could send to that passes `filter`, in herdr's order,
-- or nil and an error. Each is
-- { address, kind, status, cwd, title, where, same_tab, same_space }.
-- `filter`: nil for every agent; a table of fields that must all match, such
-- as { same_tab = true } or { same_space = true, kind = "codex" }; or a
-- function that answers true for the agents to keep. Asking for the tab's
-- agents and, when there are none, asking again for all of them is a caller's
-- choice, not one made here.
function M.all(filter, exec)
  local list, err = hc.all_agents(exec)
  if not list then return nil, err end
  if filter == nil then return list end
  local keep = type(filter) == "function" and filter
    or function(agent)
      for field, value in pairs(filter) do
        if agent[field] ~= value then return false end
      end
      return true
    end
  return vim.tbl_filter(keep, list)
end

-- Sends `text` to `agent` (one from `all`, or its address). `opts.submit`
-- types it and presses Enter; without it the text is only pasted at the
-- agent's prompt. It returns true when the delivery has started, or false and
-- an error; `opts.on_done(ok, err)` answers when it has finished (a paste
-- has already finished when this returns, after about a second of reading the
-- agent's screen). Without `on_done` a failure is reported with vim.notify.
function M.deliver(agent, text, opts)
  opts = opts or {}
  local address = type(agent) == "table" and (agent.address or agent.pane_id) or agent
  if type(address) ~= "string" or address == "" then return false, "no agent to send to" end
  text = tostring(text or ""):gsub("\r\n", "\n")
  if text:match("^%s*$") then return false, "nothing to send" end
  local done = function(ok, err)
    if opts.on_done then return opts.on_done(ok, err) end
    if not ok then vim.notify("tmr-nvim: " .. tostring(err), vim.log.levels.ERROR) end
  end
  if opts.submit then return hc.send_async(address, text, done) end
  local ok, err = hc.paste(address, text)
  done(ok, err)
  return ok, err
end

local backends = { tui = require("tmr-nvim.tui"), app = require("tmr-nvim.hc") }

local function backend() return backends[exec_mod.host()] end

-- This workspace's (app: this space's) agents, sorted by title, or nil and an error.
function M.list(exec)
  local list, err = backend().agents(exec)
  if list then table.sort(list, function(x, y) return x.title < y.title end) end
  return list, err
end

-- Delivers `text` to the agent: submitted (Enter pressed for you), or pasted
-- at its cursor. true, or false and an error.
function M.send(pane_id, text, opts, exec)
  return backend().send(pane_id, text, (opts or {}).submit == true, exec)
end

-- Resolve the one agent to target without a picker, or nil when it's ambiguous.
-- `list` is already workspace-scoped by M.list. Narrowest unambiguous match wins:
--   1. a single agent sharing the current tab (`same_tab`) — the sibling pane,
--      same convention the file picker uses to find "the agent in this tab";
--   2. otherwise, a lone agent in the workspace.
-- Anything ambiguous (2+ candidates) returns nil so the caller shows the picker.
function M.resolve(list)
  if #list == 1 then return list[1] end
  local in_tab = vim.tbl_filter(function(a) return a.same_tab end, list)
  if #in_tab == 1 then return in_tab[1] end
  return nil
end

function M.display(agent)
  local tail = vim.fn.fnamemodify(agent.cwd, ":t")
  -- Lead with the agent kind (pi/claude/codex…) — the actual agent identity —
  -- then its state and where it's running. (The terminal title tended to just
  -- repeat the workspace/repo name shown by the cwd tail.)
  return string.format("%s · %s · %s", agent.kind, agent.status, tail)
end

return M
