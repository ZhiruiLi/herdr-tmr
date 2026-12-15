local M = {}

-- Whether this nvim is the one the TMR mod started for a tab. The mod says so
-- by calling `require("tmr-nvim").start(tab, cache)`, which sets
-- `vim.g.tmr_nvim_tab`; TMR_NVIM_HOST=app says the same for an app nvim that
-- was started some other way.
function M.is_app()
  return vim.g.tmr_nvim_tab ~= nil or vim.env.TMR_NVIM_HOST == "app"
end

-- Where comments go from this nvim (`agents.lua` picks the backend by it):
--   "app": every nvim in a Herdr app terminal, through `hc`: the app's own
--          nvim (the mod's, see is_app()), and any other nvim in a herdr-core
--          terminal (HC_TERMINAL_ID), on this computer or a remote machine;
--   "tui": a herdr TUI pane (HERDR_PANE_ID or HERDR_WORKSPACE_ID), through
--          the `herdr` CLI; it wins over HC_TERMINAL_ID, which a TUI started
--          inside a core terminal passes on; and when nothing says otherwise
--          (the `herdr` CLI's error then says what is missing).
function M.host()
  if M.is_app() then return "app" end
  if vim.env.HERDR_PANE_ID or vim.env.HERDR_WORKSPACE_ID then return "tui" end
  if vim.env.HC_TERMINAL_ID then return "app" end
  return "tui"
end

-- Runs argv to the end. opts.stdin: text fed to it. A program that can't be
-- started (not on PATH) is exit 127 with the reason, not a Lua error.
function M.default_exec(argv, opts)
  local ok, proc = pcall(vim.system, argv, { text = true, stdin = opts and opts.stdin })
  if not ok then
    return { code = 127, stdout = "", stderr = "cannot run " .. argv[1] .. ": " .. tostring(proc) }
  end
  local r = proc:wait()
  return { code = r.code, stdout = r.stdout or "", stderr = r.stderr or "" }
end

return M
