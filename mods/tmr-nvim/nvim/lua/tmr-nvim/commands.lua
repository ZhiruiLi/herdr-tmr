-- :Tmr user command with scoped subcommands (comment/list/send/submit/ref)
-- and completions, plus :Herdr, the name the upstream plugin used, which
-- forwards to :Tmr. Private module; the public API lives in tmr-nvim.init.
local M = {}

local subcommands = { "comment", "list", "send", "submit", "ref" }
local DESC = "tmr-nvim: comment, list, send, or submit code annotations; reference a line range"

local function complete(arg_lead, cmdline)
  return require("tmr-nvim.commands").complete(arg_lead, cmdline)
end

-- Idempotent: delete-then-create also replaces lazy.nvim's `cmd` placeholder.
function M.register()
  pcall(vim.api.nvim_del_user_command, "Tmr")
  vim.api.nvim_create_user_command("Tmr", function(opts)
    require("tmr-nvim.commands").run(opts)
  end, {
    nargs = "?",
    range = true,
    desc = DESC,
    complete = complete,
  })
  -- The alias runs :Tmr itself, with the range it was given.
  pcall(vim.api.nvim_del_user_command, "Herdr")
  vim.api.nvim_create_user_command("Herdr", function(opts)
    vim.cmd({ cmd = "Tmr", args = opts.fargs, range = { opts.line1, opts.line2 } })
  end, {
    nargs = "?",
    range = true,
    desc = "tmr-nvim: alias of :Tmr",
    complete = complete,
  })
end

-- Complete the subcommand word only; the cmdline anchor skips any range
-- prefix (:'<,'>, :5,10) and stops after a full subcommand.
function M.complete(arg_lead, cmdline)
  local after
  for _, name in ipairs({ "Tmr", "Herdr" }) do
    local _, at = cmdline:find(name .. "%s+", 1)
    if at then after = at break end
  end
  if not after then
    return {}
  end
  local lead = cmdline:sub(after + 1)
  if not lead:match("^%w*$") then
    return {}
  end
  return vim.iter(subcommands)
    :filter(function(s) return vim.startswith(s, lead) end)
    :totable()
end

-- Dispatch a subcommand; `comment` and `ref` honor the command range (cursor
-- line by default, or :'<,'>/:5,10 when given).
function M.run(opts)
  local hn = require("tmr-nvim")
  local sub = opts.fargs[1]
  if sub == "comment" then
    hn.comment_range(opts.line1, opts.line2)
  elseif sub == "ref" then
    hn.ref_range(opts.line1, opts.line2)
  elseif sub == "list" then
    hn.list_comments()
  elseif sub == "send" then
    hn.send_all({ submit = false })
  elseif sub == "submit" then
    hn.send_all({ submit = true })
  else
    vim.notify(
      string.format("Tmr: unknown subcommand %q (expected: %s)", sub or "", table.concat(subcommands, ", ")),
      vim.log.levels.ERROR,
      { title = "tmr-nvim" }
    )
  end
end

return M
