local M = {}
local comments = require("tmr-nvim.comments")
local prompt = require("tmr-nvim.prompt")
local agents = require("tmr-nvim.agents")
local ui = require("tmr-nvim.ui")

M.config = { prefix = "<leader>a", keymaps = true, clear_after_send = true }

-- Callback of each default keymap this plugin set, by mode and keys. setup()
-- can run more than once (the mod calls it again after the user's config
-- did): a map that is still ours is replaced quietly, while any other map on
-- those keys belongs to the user and is left alone.
local own_maps = {}

local function map(mode, lhs, rhs, desc)
  local keys = vim.api.nvim_replace_termcodes(lhs, true, true, true)
  local id = mode .. keys
  local existing = vim.fn.maparg(keys, mode, false, true)
  local ours = own_maps[id] ~= nil and existing.callback == own_maps[id]
  if not vim.tbl_isempty(existing) and not ours then
    vim.notify("tmr-nvim: not overriding existing map " .. lhs, vim.log.levels.WARN)
    return
  end
  vim.keymap.set(mode, lhs, rhs, { desc = desc })
  own_maps[id] = rhs
end

function M.setup(config)
  M.config = vim.tbl_deep_extend("force", M.config, config or {})
  -- Ensure :Tmr is registered (also done from plugin/tmr-nvim.lua).
  require("tmr-nvim.commands").register()
  -- Default keymaps stay opt-out (keymaps = true) for backward compatibility.
  -- Prefer the :Tmr command or the Lua API and set keymaps = false to bind
  -- your own; the README's Shortcuts section lists both.
  if M.config.keymaps then
    local p = M.config.prefix
    map("x", p .. "c", function() M.comment_selection() end, "tmr-nvim: comment selection")
    map("n", p .. "c", function() M.comment_line() end, "tmr-nvim: comment line")
    map("n", p .. "l", function() M.list_comments() end, "tmr-nvim: list comments")
    map("n", p .. "s", function() M.send_all({ submit = false }) end, "tmr-nvim: paste comments to agent")
    map("n", p .. "S", function() M.send_all({ submit = true }) end, "tmr-nvim: send comments to agent")
    map("x", p .. "i", function() M.ref_selection() end, "tmr-nvim: reference selection at agent cursor")
    map("n", p .. "i", function() M.ref_line() end, "tmr-nvim: reference line at agent cursor")
  end
  -- Only in the nvim the mod started for a tab.
  if require("tmr-nvim.exec").is_app() then
    require("tmr-nvim.app").setup()
  end
end

-- The mod starts a tab's nvim with
-- `--cmd "lua require('tmr-nvim').start('<tab>', '<cache>')"`: this nvim is
-- the tab's, `cache` is the folder the mod keeps its files in (absolute, with
-- forward slashes). The app side starts once the person's config has run, so
-- their explorer keys are there to take over.
local started = false

function M.start(tab, cache_dir)
  vim.g.tmr_nvim_tab = tab
  vim.g.tmr_nvim_cache = cache_dir
  if started then return end
  started = true
  if vim.v.vim_did_enter == 1 then
    require("tmr-nvim.app").setup()
  else
    vim.api.nvim_create_autocmd("VimEnter", {
      once = true,
      callback = function() require("tmr-nvim.app").setup() end,
    })
  end
end

-- Internal primitive behind comment_line(), comment_selection(), and :Tmr comment.
-- span is { start_line = n, end_line = n, cols = { start_col, end_col }? }.
local function comment_span(span)
  local bufnr = vim.api.nvim_get_current_buf()
  ui.input_comment(function(text)
    local id = comments.add(bufnr, span, text)
    ui.decorate(id)
  end)
end

function M.comment_range(start_line, end_line)
  comment_span({ start_line = start_line, end_line = end_line })
end

function M.comment_selection()
  vim.cmd([[execute "normal! \<esc>"]]) -- materialize '< '> marks
  comment_span(ui.visual_region())
end

function M.comment_line()
  local l = vim.api.nvim_win_get_cursor(0)[1]
  M.comment_range(l, l)
end

-- Edit a comment's text in place (undecorate → edit → re-decorate so the callout
-- reflects the new text). `on_done` (optional) fires after the input closes.
function M.edit_comment(c, on_done)
  vim.ui.input({ prompt = "Edit comment: ", default = c.text }, function(t)
    if t and t ~= "" and t ~= c.text then
      ui.undecorate(c.id)
      comments.edit(c.id, t)
      ui.decorate(c.id)
    end
    if on_done then
      on_done()
    end
  end)
end

function M.delete_comment(c)
  ui.undecorate(c.id)
  comments.delete(c.id)
end

-- Interactive list: hover auto-jumps to each comment, <CR> edits, `d` deletes,
-- `q`/<Esc> closes. No secondary jump/edit/delete menu.
function M.list_comments()
  ui.comment_list({
    edit = function(c, refresh)
      M.edit_comment(c, refresh)
    end,
    delete = function(c)
      M.delete_comment(c)
    end,
  })
end

function M._git_context(cwd)
  local ok, r = pcall(function()
    return vim.system({ "git", "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD" },
      { text = true, cwd = cwd }):wait()
  end)
  if not ok or r.code ~= 0 then return nil end
  local root, branch = r.stdout:match("([^\n]*)\n([^\n]*)")
  if not root then return nil end
  return string.format("repo: %s, branch: %s",
    vim.fn.fnamemodify(vim.trim(root), ":t"), vim.trim(branch))
end

-- Single funnel for every send (pending comments and bare references alike), so
-- the agent resolution, the picker fallback, and the "agent is working" warning
-- all live in exactly one place. `build_payload(agent)` runs once the agent is
-- resolved -- paths are shortened against that agent's cwd. `on_sent(agent,
-- payload)` runs only after a successful dispatch.
local function deliver_to_agent(build_payload, opts, on_sent)
  local agent_list, err = agents.list()
  if not agent_list then
    vim.notify("tmr-nvim: " .. err, vim.log.levels.ERROR)
    return
  end
  local function deliver(agent)
    if agent.status == "working" then
      vim.notify("tmr-nvim: " .. agents.display(agent) .. " is working — sending anyway", vim.log.levels.WARN)
    end
    local payload = build_payload(agent)
    local ok, derr = agents.send(agent.pane_id, payload, opts)
    if not ok then
      vim.notify("tmr-nvim: " .. derr, vim.log.levels.ERROR)
      return
    end
    on_sent(agent, payload)
  end
  -- Skip the picker when the target is unambiguous (the common one-agent case);
  -- fall back to the picker only when 2+ agents could plausibly be meant.
  local agent = agents.resolve(agent_list)
  if agent then
    deliver(agent)
  else
    ui.pick_agent(agent_list, deliver)
  end
end

function M.send_all(opts)
  local list = comments.list()
  if #list == 0 then
    vim.notify("tmr-nvim: no comments to send", vim.log.levels.INFO)
    return
  end
  local items = {}
  for _, c in ipairs(list) do
    table.insert(items, { comment = c, snippet = comments.snippet(c.id) })
  end
  local first_file = list[1].file
  local cwd = first_file ~= "" and vim.fn.fnamemodify(first_file, ":h") or nil
  local header_context = M._git_context(cwd)
  deliver_to_agent(function(agent)
    return prompt.format(items, { header_context = header_context, cwd = agent.cwd })
  end, opts, function(agent)
    if M.config.clear_after_send then
      for _, c in ipairs(list) do
        M.delete_comment(c)
      end
    end
    vim.notify(string.format("tmr-nvim: sent %d comment(s) to %s", #list, agent.title))
  end)
end

-- Range primitive behind ref_line(), ref_selection(), and :Tmr ref. Sends a
-- bare `path:line` citation and nothing else -- no comment, no code, no header,
-- and never a submit -- so it lands in the middle of a message you are still
-- typing. Pending comments are untouched.
function M.ref_range(start_line, end_line)
  local bufnr = vim.api.nvim_get_current_buf()
  local file = vim.api.nvim_buf_get_name(bufnr)
  if file == "" then
    vim.notify("tmr-nvim: buffer has no file to reference", vim.log.levels.WARN)
    return
  end
  local item = { file = file, start_line = start_line, end_line = end_line }
  deliver_to_agent(function(agent)
    return prompt.format_ref(item, { cwd = agent.cwd })
  end, { submit = false }, function(_, payload)
    vim.notify("tmr-nvim: referenced " .. vim.trim(payload))
    -- A reference points at the file on disk, so unwritten changes are
    -- invisible to whoever opens it. Worth saying out loud; not worth blocking
    -- over. Only after a send, so a cancelled picker stays silent.
    if vim.bo[bufnr].modified then
      vim.notify("tmr-nvim: buffer has unsaved changes — the agent reads the file on disk",
        vim.log.levels.WARN)
    end
  end)
end

function M.ref_selection()
  vim.cmd([[execute "normal! \<esc>"]]) -- materialize '< '> marks
  local s, e = ui.visual_range()
  M.ref_range(s, e)
end

function M.ref_line()
  local l = vim.api.nvim_win_get_cursor(0)[1]
  M.ref_range(l, l)
end

function M.statusline()
  local n = #comments.list()
  return n == 0 and "" or ("● " .. n)
end

-- The basic pieces for sending text to an agent, for a keymap or a command of
-- the person's own: `agents(filter)` lists the agents this nvim could send to
-- (nil and an error when herdr cannot be reached), and `send(agent, text,
-- opts)` sends `text` to one of them (opts.submit: type it and press Enter;
-- default: paste only; opts.on_done(ok, err): called when the delivery has
-- finished). Which agent and which text are the caller's decisions.
-- `filter`: nil for every agent; a table of fields that must all match, such
-- as { same_tab = true } or { same_space = true }; or a function.
function M.agents(filter) return require("tmr-nvim.agents").all(filter) end

function M.send(agent, text, opts) return require("tmr-nvim.agents").deliver(agent, text, opts) end

-- The space's scratch notes: `scratch_file()` is the file `tmr-nvim.scratch`
-- (alt-m) opens, and raises a Lua error when this nvim is in no Herdr space;
-- `scratch_open(opts)` opens it (`opts.how`: "tab" (the default), "buffer",
-- "split", "vsplit", "float" or a function) and marks the buffer and tab;
-- `scratch_mark(opts)` marks a buffer and tab opened some other way;
-- `is_scratch(bufnr)`, `is_scratch_tab(tabnr)`, `scratch_tab()` and
-- `scratch_buffer()` answer what is scratch; `scratch_tabline()` is the
-- tabline that calls a scratch tab SCRATCH. `SCRATCH_VAR` is the buffer and
-- tab variable the marks are in, `SCRATCH_LABEL` the tab's name.
function M.scratch_file() return require("tmr-nvim.scratch").file() end

-- `scratch_open(opts)` opens the notes the way `opts.how` says; see
-- `tmr-nvim.scratch`. The string form is as for `scratch_toggle` below.
function M.scratch_open(opts, how, single)
  if type(opts) == "string" then opts = { path = opts, how = how, single = single } end
  return require("tmr-nvim.scratch").open(opts)
end

-- `scratch_buffer_toggle(path, own)`: the notes as a buffer in a window of the
-- tab page, which is what the mod's alt-m asks for: opened in the window nvim
-- has when no window shows them, written and closed by going back to what
-- that window showed when one does. `own` says the nvim was started for the
-- notes: it ends with them when it shows nothing else. "opened", "closed" or
-- "kept" is answered. The arguments are a string and a boolean, for the
-- Vimscript expression the mod sends over `--remote-expr`.
function M.scratch_buffer_toggle(path, own)
  local scratch = require("tmr-nvim.scratch")
  if not scratch.shown() then scratch.open_buffer(path, own == true); return "opened" end
  return scratch.close_buffer() and "closed" or "kept"
end

-- `scratch_toggle(path, how, single)`: the notes are closed when they are
-- open and opened when they are not, and "opened", "closed" or "kept" (notes
-- that would not close) is answered. With `how = "buffer"` they are a buffer
-- in a window of the tab page, as `scratch_buffer_toggle` opens them; any
-- other way is the scratch tab, closed with its tab. The string form is for
-- the Vimscript expressions a mod sends over `--remote-expr`.
function M.scratch_toggle(opts, how, single)
  if type(opts) == "string" then opts = { path = opts, how = how, single = single } end
  if opts.how == "buffer" then return M.scratch_buffer_toggle(opts.path) end
  local scratch = require("tmr-nvim.scratch")
  if not scratch.tab() then scratch.open(opts); return "opened" end
  return scratch.close() and "closed" or "kept"
end

function M.scratch_mark(opts) return require("tmr-nvim.scratch").mark(opts) end

function M.scratch_tab() return require("tmr-nvim.scratch").tab() end

function M.scratch_buffer() return require("tmr-nvim.scratch").buffer() end

function M.is_scratch(bufnr) return require("tmr-nvim.scratch").is_buffer(bufnr) end

function M.is_scratch_tab(tabnr) return require("tmr-nvim.scratch").is_tab(tabnr) end

function M.scratch_tabline() return require("tmr-nvim.scratch").tabline() end

M.SCRATCH_VAR = require("tmr-nvim.scratch").VAR
M.SCRATCH_LABEL = require("tmr-nvim.scratch").LABEL

-- For the person's own keymaps: the mod maps no key in nvim.
--   vim.keymap.set("n", "<leader>e", function() require("tmr-nvim").toggle_tree() end)
--   vim.keymap.set("n", "<leader>E", function() require("tmr-nvim").reveal_tree() end)
-- Both do something in the tab's nvim only: another nvim has no tree to show.
function M.toggle_tree() require("tmr-nvim.app").toggle() end

function M.reveal_tree() require("tmr-nvim.app").reveal() end

return M
