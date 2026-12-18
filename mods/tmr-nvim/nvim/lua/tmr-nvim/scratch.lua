-- The space's scratch notes: one Markdown file per space in
-- ~/.config/tmr-nvim/scratch, named after the space and its id, found the way
-- the mod finds it (scratch.js `scratchFile`).
--
-- Open it the way you like (`open`): the buffer and the tab it is shown in
-- are marked as scratch, so that everything else can ask (`is_buffer`,
-- `is_tab`, `tab`, `buffer`) instead of keeping its own marks. No option of
-- the buffer or of nvim is set here, but the tabline that shows a scratch
-- tab's name (put back when no scratch tab is left) and the buffer's own
-- autosave.
--
-- The mod's key (alt-m) opens the notes as a plain buffer in the window nvim
-- has (`open_buffer`, `close_buffer`): the tab is not marked. The mod names
-- the pane of that nvim for the notes while it shows a file of the scratch
-- folder, from the state file, however that file was opened.
local hc = require("tmr-nvim.hc")

local M = {}

-- The buffer and tab variable that marks a scratch; its value is the file's path.
M.VAR = "tmr_nvim_scratch"
-- What a scratch tab is called in the tabline.
M.LABEL = "SCRATCH"

local function str(v) return type(v) == "string" and v ~= "" and v or nil end
local function obj(v) return type(v) == "table" and v or {} end

-- A name a file name can hold: what the mod keeps (path.js `safeName`).
local function safe(text) return (tostring(text):gsub("[^A-Za-z0-9_-]", "-")) end

-- The folder the files are in.
function M.dir()
  return vim.fs.normalize(vim.fs.joinpath(vim.fn.expand("~"), ".config", "tmr-nvim", "scratch"))
end

-- The Herdr space this nvim is in: { id, name }, or nil and what is wrong.
-- A nvim in a Herdr terminal asks the core for its terminal's labels; the
-- nvim the mod started for a tab, with no terminal to ask, knows its space
-- from `vim.g.tmr_nvim_tab` ("<space>:<tab>").
function M.space()
  local me = str(vim.env.HC_TERMINAL_ID)
  local id = nil
  if me then
    local res, err = hc.call({ { "terminal.get", { terminal = me } } })
    if not res then return nil, err end
    id = str(obj(obj(res[1]).labels)["herdr.space"])
    if not id then return nil, "this terminal (" .. me .. ") is in no Herdr space" end
  else
    local own = str(vim.g.tmr_nvim_tab)
    id = own and own:match("^([^:]+):") or nil
    if not id then return nil, "this nvim is in no Herdr app terminal" end
  end
  local res, err = hc.call({ { "doc.get", { name = "herdr-app" } } })
  if not res then return nil, err end
  for _, s in ipairs(obj(obj(obj(res[1]).value).spaces)) do
    if str(obj(s).id) == id then return { id = id, name = str(obj(s).name) or "" } end
  end
  return { id = id, name = "" }
end

-- The file of this space's scratch notes. The folder is made if it is
-- missing; the file itself is made when it is first written.
--
-- Raises a Lua error when this nvim is in no Herdr space (or the core does
-- not answer): the usual way to say a call cannot do what it was asked to.
-- A caller that wants a message instead of an error uses
-- `local ok, path = pcall(require("tmr-nvim").scratch_file)`.
function M.file()
  local space, err = M.space()
  if not space then error("tmr-nvim: " .. err, 0) end
  local folder = M.dir()
  pcall(vim.fn.mkdir, folder, "p")
  local id = safe(space.id)
  for _, path in ipairs(vim.fn.glob(folder .. "/*", false, true)) do
    local name = vim.fs.basename(path)
    if name == id .. ".md" or name:sub(-(#id + 4)) == "-" .. id .. ".md" then return path end
  end
  local stem = safe(vim.trim(space.name)):gsub("^%-+", ""):gsub("%-+$", "")
  return vim.fs.joinpath(folder, (stem ~= "" and stem .. "-" or "") .. id .. ".md")
end

-- ---------------------------------------------------------------------------
-- Marks
-- ---------------------------------------------------------------------------

local function get_var(kind, handle, name)
  local ok, value = pcall(vim.api[kind .. "_get_var"], handle, name)
  return ok and value or nil
end

-- Whether the buffer (the current one by default) is a scratch.
function M.is_buffer(bufnr)
  return get_var("nvim_buf", bufnr or 0, M.VAR) ~= nil
end

-- Whether the tab (the current one by default) is a scratch tab.
function M.is_tab(tabnr)
  return get_var("nvim_tabpage", tabnr or 0, M.VAR) ~= nil
end

-- The scratch tab and its file's path, or nil.
function M.tab()
  for _, tab in ipairs(vim.api.nvim_list_tabpages()) do
    local path = get_var("nvim_tabpage", tab, M.VAR)
    if path then return tab, path end
  end
end

-- A loaded scratch buffer and its file's path, or nil.
function M.buffer()
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    local path = get_var("nvim_buf", buf, M.VAR)
    if path then return buf, path end
  end
end

-- Writes the buffer when it is left, when insert mode ends, and a second
-- after a change made outside insert mode: a note is not something to lose.
local function autosave(buf)
  local group = vim.api.nvim_create_augroup("tmr_nvim_scratch_" .. buf, { clear = true })
  local function save()
    if not vim.api.nvim_buf_is_valid(buf) or not vim.bo[buf].modified then return end
    if vim.api.nvim_buf_get_name(buf) == "" then return end
    pcall(vim.api.nvim_buf_call, buf, function() vim.cmd("silent! write") end)
  end
  vim.api.nvim_create_autocmd({ "BufLeave", "BufWinLeave", "InsertLeave" }, { group = group, buffer = buf, callback = save })
  local pending = false
  vim.api.nvim_create_autocmd("TextChanged", {
    group = group,
    buffer = buf,
    callback = function()
      if pending then return end
      pending = true
      vim.defer_fn(function() pending = false; save() end, 1000)
    end,
  })
end

-- Marks the buffer and the tab as scratch: both get the variable, with the
-- file's path. `opts.buf` and `opts.tab` default to the current ones, and
-- `opts.path` to the buffer's own name, or to this space's scratch file when
-- the buffer has none. `opts.tab = false` marks the buffer alone: a buffer
-- shown in a window of a tab is not a scratch tab. The buffer is autosaved
-- from then on.
function M.mark(opts)
  opts = opts or {}
  local buf = opts.buf or vim.api.nvim_get_current_buf()
  local tab = opts.tab
  if tab == nil then tab = vim.api.nvim_get_current_tabpage() end
  local path = opts.path or vim.api.nvim_buf_get_name(buf)
  if path == "" then path = M.file() end
  vim.api.nvim_buf_set_var(buf, M.VAR, path)
  if tab then vim.api.nvim_tabpage_set_var(tab, M.VAR, path) end
  autosave(buf)
  return path
end

-- ---------------------------------------------------------------------------
-- A buffer in a window
-- ---------------------------------------------------------------------------

-- What a window showed before the notes (a window variable): where closing
-- them goes back to.
local PREV = "tmr_nvim_scratch_prev"

-- Whether the Neovim was started for the notes (a window variable): with
-- nothing else in the window, closing them ends it, and its pane closes.
local OWN = "tmr_nvim_scratch_own"

-- The window of this tab page that shows a scratch buffer, the current one
-- first, or nil. A floating window is not the pane's, and is left alone.
local function scratch_win()
  local cur = vim.api.nvim_get_current_win()
  if M.is_buffer(vim.api.nvim_win_get_buf(cur)) then return cur end
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    if vim.api.nvim_win_get_config(win).relative == "" and M.is_buffer(vim.api.nvim_win_get_buf(win)) then return win end
  end
end

-- Whether a window of this tab page shows the notes.
function M.shown() return scratch_win() ~= nil end

-- Whether a buffer is nothing to go back to: the notes themselves (`:edit`
-- takes over an empty unnamed buffer, so what was remembered can be them), a
-- buffer that is gone, or an empty unnamed one.
local function nothing(buf)
  if not vim.api.nvim_buf_is_valid(buf) or M.is_buffer(buf) then return true end
  return vim.api.nvim_buf_get_name(buf) == "" and not vim.bo[buf].modified
end

-- Opens the notes in the current window as a plain buffer (`edit`, which
-- leaves the folder where it is) and marks the buffer alone. What the window
-- showed is remembered, so that closing the notes goes back to it. `own` says
-- the nvim was started for them.
function M.open_buffer(path, own)
  local win = vim.api.nvim_get_current_win()
  path = path or M.file()
  local before = vim.api.nvim_win_get_buf(win)
  if not M.is_buffer(before) then vim.api.nvim_win_set_var(win, PREV, before) end
  vim.api.nvim_win_set_var(win, OWN, own == true)
  vim.cmd("edit " .. vim.fn.fnameescape(path))
  M.mark({ path = path, tab = false })
  return path
end

-- Closes the notes when a window of this tab page shows them: they are
-- written, and that window goes back to the buffer it showed before (the
-- alternate one when the notes were opened some other way, an empty buffer
-- when there is none). A window of a Neovim that was started for the notes
-- closes with them when it showed nothing before, which ends that Neovim
-- when it was the only window. True when they are closed; false and an error
-- when they are not shown, or when they hold changes that could not be
-- written.
function M.close_buffer()
  local win = scratch_win()
  if not win then return false, "the scratch notes are not shown" end
  local buf = vim.api.nvim_win_get_buf(win)
  if vim.bo[buf].modified then
    if vim.api.nvim_buf_get_name(buf) == "" then return false, "the notes have no file to write to" end
    pcall(vim.api.nvim_buf_call, buf, function() vim.cmd("silent! write") end)
    if vim.bo[buf].modified then return false, "the notes could not be written" end
  end
  local ok, prev = pcall(vim.api.nvim_win_get_var, win, PREV)
  local own = select(2, pcall(vim.api.nvim_win_get_var, win, OWN)) == true
  if not ok or nothing(prev) then
    -- Nothing to go back to: the alternate buffer, if it is something. A
    -- Neovim that was started for the notes has nothing else to show.
    if own then
      prev = nil
    else
      ok, prev = pcall(vim.api.nvim_win_call, win, function() return vim.fn.bufnr("#") end)
      prev = (ok and type(prev) == "number" and prev > 0 and not nothing(prev)) and prev or nil
    end
  end
  if prev then
    vim.api.nvim_win_set_buf(win, prev)
  elseif own then
    -- The window closes once this call has answered: a Neovim that quits
    -- while it is asked something cannot reply. With it the last window, the
    -- Neovim goes too. A quit that is refused (another window has unsaved
    -- changes) leaves an empty buffer in its place.
    vim.schedule(function()
      if not vim.api.nvim_win_is_valid(win) then return end
      local quit = pcall(vim.api.nvim_win_call, win, function() vim.cmd("quit") end)
      if not quit and vim.api.nvim_win_is_valid(win) then
        pcall(vim.api.nvim_win_call, win, function() vim.cmd("enew") end)
        pcall(vim.api.nvim_win_del_var, win, PREV)
        pcall(vim.api.nvim_win_del_var, win, OWN)
      end
    end)
    return true
  else
    vim.api.nvim_win_call(win, function() vim.cmd("enew") end)
  end
  pcall(vim.api.nvim_win_del_var, win, PREV)
  pcall(vim.api.nvim_win_del_var, win, OWN)
  return true
end

-- ---------------------------------------------------------------------------
-- The tabline
-- ---------------------------------------------------------------------------

-- nvim has no name for a tab page, so a scratch tab's name is drawn here. The
-- other tabs look as the default tabline draws them.
local function plain_wins(tab)
  return vim.tbl_filter(function(win)
    return vim.api.nvim_win_get_config(win).relative == ""
  end, vim.api.nvim_tabpage_list_wins(tab))
end

-- The tabs other than `keep` that show nothing: one window with an empty,
-- unnamed, unmodified buffer (what a nvim started without a file has).
local function empty_tabs(keep)
  local out = {}
  for _, tab in ipairs(vim.api.nvim_list_tabpages()) do
    if tab ~= keep and #plain_wins(tab) == 1 then
      local buf = vim.api.nvim_win_get_buf(vim.api.nvim_tabpage_get_win(tab))
      if vim.api.nvim_buf_get_name(buf) == "" and vim.bo[buf].buftype == "" and not vim.bo[buf].modified then
        out[#out + 1] = tab
      end
    end
  end
  return out
end

local function truncate(text, width)
  while text ~= "" and vim.fn.strdisplaywidth(text) > width do
    text = vim.fn.strcharpart(text, 0, vim.fn.strchars(text) - 1)
  end
  return text
end

local function tab_label(tab, width)
  local wins = plain_wins(tab)
  local modified = false
  for _, win in ipairs(wins) do
    if vim.bo[vim.api.nvim_win_get_buf(win)].modified then modified = true end
  end
  local prefix = #wins > 1 and tostring(#wins) or ""
  if modified then prefix = prefix .. "+" end
  if prefix ~= "" then prefix = prefix .. " " end
  local name = vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(vim.api.nvim_tabpage_get_win(tab)))
  local label = name == "" and "[No Name]" or vim.fn.pathshorten(vim.fn.fnamemodify(name, ":~"))
  return truncate(prefix .. label, width)
end

-- The tabline with every scratch tab called SCRATCH.
function M.tabline()
  local tabs = vim.api.nvim_list_tabpages()
  local cur = vim.api.nvim_get_current_tabpage()
  -- As the default tabline does: the width shared by the tabs, 6 columns at least.
  local width = math.max(math.floor((vim.o.columns - 1 + #tabs / 2) / #tabs), 6)
  local parts = {}
  for i, tab in ipairs(tabs) do
    local hl = tab == cur and "%#TabLineSel#" or "%#TabLine#"
    local label = M.is_tab(tab) and M.LABEL or tab_label(tab, width - 2)
    parts[#parts + 1] = ("%%%dT%s %s %%T"):format(i, hl, label)
  end
  parts[#parts + 1] = "%#TabLineFill#%<"
  if #tabs > 1 then parts[#parts + 1] = "%999XX%X" end
  return table.concat(parts)
end

-- The 'tabline' this nvim had before the plugin drew one, and what it sets.
local tabline_before, tabline_ours = nil, "%!v:lua.require('tmr-nvim').scratch_tabline()"

local function show_tabline()
  if tabline_before ~= nil then return end
  tabline_before = vim.o.tabline
  vim.o.tabline = tabline_ours
  vim.api.nvim_create_autocmd("TabClosed", {
    group = vim.api.nvim_create_augroup("tmr_nvim_scratch_tabline", { clear = true }),
    callback = function()
      vim.schedule(function()
        restore_tabline()
        -- The mod named the pane for the notes; it takes the name back.
        if not M.tab() then pcall(function() require("tmr-nvim.app").request("scratch-gone") end) end
      end)
    end,
  })
end

function restore_tabline()
  if tabline_before == nil or M.tab() then return end
  -- Only what the plugin set is put back; a tabline set since is the person's.
  if vim.o.tabline == tabline_ours then vim.o.tabline = tabline_before end
  tabline_before = nil
end

-- Closes the notes' tab when one is open, wherever it is. True when it is
-- closed; false and an error when it is not open, or when that tab holds
-- unsaved changes in another window and would not close.
function M.close()
  local tab = M.tab()
  if not tab then return false, "the scratch notes are not open" end
  local current = vim.api.nvim_get_current_tabpage()
  vim.api.nvim_set_current_tabpage(tab)
  -- The notes are the only tab: write them and leave nvim (`:tabclose` refuses
  -- the last tab), which closes the pane they were opened in.
  local last = #vim.api.nvim_list_tabpages() == 1
  if last then
    local buf = vim.api.nvim_win_get_buf(vim.api.nvim_tabpage_get_win(tab))
    if vim.bo[buf].modified and vim.api.nvim_buf_get_name(buf) ~= "" then
      pcall(vim.api.nvim_buf_call, buf, function() vim.cmd("silent! write") end)
    end
  end
  local ok, err = pcall(vim.cmd, last and "quit" or "tabclose")
  if current ~= tab and vim.api.nvim_tabpage_is_valid(current) then
    vim.api.nvim_set_current_tabpage(current)
  end
  if not ok then return false, tostring(err) end
  return true
end

-- ---------------------------------------------------------------------------
-- Opening
-- ---------------------------------------------------------------------------

-- The mod names the pane of the tab's nvim for the notes when they open, and
-- takes the name back when they close (the TabClosed handler above). The
-- answer of a request that changes tabs does not always reach the mod, so
-- this is how it hears what happened.
local function say_opened()
  pcall(function() require("tmr-nvim.app").request("scratch-opened") end)
end

local function open_float(path)
  local buf = vim.fn.bufadd(path)
  vim.fn.bufload(buf)
  local width = math.max(math.floor(vim.o.columns * 0.8), 20)
  local height = math.max(math.floor(vim.o.lines * 0.8), 5)
  return vim.api.nvim_open_win(buf, true, {
    relative = "editor",
    width = width,
    height = height,
    row = math.floor((vim.o.lines - height) / 2),
    col = math.floor((vim.o.columns - width) / 2),
    style = "minimal",
    border = "rounded",
  })
end

-- Opens the space's scratch notes the way `opts.how` says and marks the
-- buffer and the tab it is shown in (`opts.path` defaults to this space's
-- file). `how`:
--   "tab"     a tab of its own, shown and called SCRATCH (the default; a
--             scratch tab that is already there is shown, not doubled)
--   "buffer"  the current window
--   "split"   a split of the current window ("vsplit" for a vertical one)
--   "float"   a floating window
--   a function  called with the path; whatever it opens is marked
-- `opts.single` (with "tab"): the other tabs that show nothing are closed, so
-- that the notes are the only tab a nvim started for them has. A tab with a
-- file or with unsaved changes stays.
-- Anything else raises a Lua error. No option of the buffer or of nvim is
-- set; the file is made when it is first written (or by the autosave).
function M.open(opts)
  opts = opts or {}
  local path = opts.path or M.file()
  local how = opts.how or "tab"
  if how == "tab" then
    local tab = M.tab()
    if tab then
      vim.api.nvim_set_current_tabpage(tab)
      show_tabline()
      say_opened()
      return path
    end
    vim.cmd("tabedit " .. vim.fn.fnameescape(path))
    show_tabline()
    if opts.single then
      local mine = vim.api.nvim_get_current_tabpage()
      local others = vim.tbl_filter(function(other) return other ~= mine end, vim.api.nvim_list_tabpages())
      if #others > 0 and #empty_tabs(mine) == #others then pcall(vim.cmd, "tabonly") end
    end
  elseif how == "buffer" then
    vim.cmd("edit " .. vim.fn.fnameescape(path))
  elseif how == "split" then
    vim.cmd("split " .. vim.fn.fnameescape(path))
  elseif how == "vsplit" then
    vim.cmd("vsplit " .. vim.fn.fnameescape(path))
  elseif how == "float" then
    open_float(path)
  elseif type(how) == "function" then
    how(path)
  else
    error("tmr-nvim: unknown way to open the scratch notes: " .. tostring(how), 0)
  end
  M.mark({ path = path })
  if how == "tab" then say_opened() end
  return path
end

return M
