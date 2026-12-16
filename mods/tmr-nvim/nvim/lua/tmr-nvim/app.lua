-- The TMR mod's side of nvim (only when the mod started this nvim for a tab:
-- `require("tmr-nvim").start(tab, cache)`; never in a nvim the person starts
-- themselves).
--
-- * One state file for the mod's tree, `<cache>/state-<tab>.json`
--   (`write_state`): the current file (every buffer switch, so the tree
--   follows it), the folder, the tree key and the last FocusGained.
-- * The tree key (`tree_key` in ~/.config/tmr-nvim/config.json, default
--   `<leader>e`) shows the native tree on the current file, or hides it when
--   it shows (nvim stays), when the tree setting is "native". It is taken
--   over when it opens a known explorer (Snacks, neo-tree, nvim-tree),
--   mapped when it is free, and left alone when it does anything else; `""`
--   maps nothing. LazyVim's other explorer keys (`<leader>E`, `<leader>fe`,
--   `<leader>fE`) focus the tree instead, when they open a known explorer.
-- * The tree key's presses, with this nvim's leader, in that state file for
--   the tree, which takes the same key to hide itself.
-- * No process for the tree: `reveal` and `toggle` write
--   `<cache>/request-<tab>.json`, which the mod watches (`request`).
-- * `tree = "nvim"`: the person's own explorer opens with the window.
local M = {}
local uv = vim.uv or vim.loop

M.EXPLORER_KEYS = { "<leader>e", "<leader>E", "<leader>fe", "<leader>fE" }
-- The ones that only focus the tree (the tree key toggles it).
M.REVEAL_KEYS = { "<leader>E", "<leader>fe", "<leader>fE" }
M.DEFAULT_TREE_KEY = "<leader>e"

-- What a mapping says about itself, as one lowercased string.
local function describe(map)
  return ((map.desc or "") .. " " .. (map.rhs or "")):lower()
end

-- What names a known explorer in a mapping's description or rhs: Snacks'
-- explorer (LazyVim's "Explorer Snacks (root dir)", `Snacks.explorer()`,
-- `Snacks.picker.explorer()`), neo-tree (`:Neotree`, LazyVim's "Explorer
-- NeoTree") and nvim-tree (`:NvimTreeToggle`). Never the bare word
-- "explorer": a "Database Explorer" is not one.
M.KNOWN_EXPLORERS = {
  "explorer snacks", "snacks explorer", "snacks%.explorer", "snacks%.picker%.explorer",
  "neo%-?tree", "nvim%-?tree",
}

-- Whether `map` (maparg(..., true)) opens a known file explorer.
function M.is_explorer(map)
  if not map or vim.tbl_isempty(map) then return false end
  local text = describe(map)
  for _, pattern in ipairs(M.KNOWN_EXPLORERS) do
    if text:find(pattern) then return true end
  end
  return false
end

-- The settings file, the same one the mod reads (read only here).
local function config_path()
  return vim.fs.normalize(vim.fs.joinpath(vim.fn.expand("~"), ".config", "tmr-nvim", "config.json"))
end

-- tmr-nvim's settings (~/.config/tmr-nvim/config.json): `tree`
-- ("native" | "nvim", default "native") and `tree_key` (default
-- `<leader>e`). {} when the file is missing or holds no JSON object.
function M.settings()
  local path = config_path()
  local read, lines = pcall(vim.fn.readfile, path)
  if not read then return {} end
  local ok, decoded = pcall(vim.json.decode, table.concat(lines, "\n"))
  if not ok or type(decoded) ~= "table" then return {} end
  for key in pairs(decoded) do
    if type(key) ~= "string" then return {} end -- a JSON array is no settings object
  end
  return {
    tree = decoded.tree == "nvim" and "nvim" or "native",
    tree_key = type(decoded.tree_key) == "string" and decoded.tree_key or M.DEFAULT_TREE_KEY,
    config = path,
  }
end

-- "native" or "nvim", read at the moment it matters (a key press), so a
-- changed setting applies without restarting nvim. The file is read again
-- only when it changed (its size and mtime), not on every press.
local cached -- {stamp, tree, config}

local function config_stamp(path)
  local st = path and uv.fs_stat(path)
  return st and ("%d:%d:%d"):format(st.size, st.mtime.sec, st.mtime.nsec) or "none"
end

function M.tree_mode()
  if cached and cached.config and config_stamp(cached.config) == cached.stamp then return cached.tree end
  local settings = M.settings()
  cached = { tree = settings.tree or "native", config = settings.config }
  cached.stamp = config_stamp(settings.config)
  return cached.tree
end

-- Whether a mapping is one of ours.
local function ours(map)
  return map and map.desc and map.desc:find("^tmr%-nvim") ~= nil
end

-- What to do with the tree key: "ours" (done already), "take" (it opens a
-- known explorer), "map" (free: nothing mapped there, nor a longer or shorter
-- key overlapping it) or "leave" (anything else).
function M.tree_key_plan(map, overlaps)
  if not map or vim.tbl_isempty(map) then return overlaps and "leave" or "map" end
  if ours(map) then return "ours" end
  if M.is_explorer(map) then return "take" end
  return "leave"
end

local NAMED = {
  space = "space", cr = "enter", enter = "enter", ["return"] = "enter", tab = "tab", bs = "backspace",
  esc = "escape", lt = "<", bslash = "\\", bar = "|", up = "up", down = "down", left = "left", right = "right",
}
local MODS = { c = "ctrl", m = "alt", a = "alt", s = "shift", d = "cmd" }
local MOD_ORDER = { "ctrl", "alt", "shift", "cmd" } -- GPUI's order in a keystroke

-- One key as the tree (GPUI) names it: "e", "E", "space", "ctrl-n".
local function key_name(text)
  if text == " " then return "space" end
  if #text == 1 then return text end
  local lower = text:lower()
  if NAMED[lower] then return NAMED[lower] end
  local parts = vim.split(text, "-", { plain = true })
  local key, has = table.remove(parts), {}
  if key == "" then key = "-" end
  for _, m in ipairs(parts) do
    if MODS[m:lower()] then has[MODS[m:lower()]] = true end
  end
  key = NAMED[key:lower()] or (#key == 1 and key:lower()) or key:lower()
  if has.shift and #key == 1 and key:match("%a") and not (has.ctrl or has.alt or has.cmd) then return key:upper() end
  local out = {}
  for _, m in ipairs(MOD_ORDER) do
    if has[m] then out[#out + 1] = m end
  end
  out[#out + 1] = key
  return table.concat(out, "-")
end

-- The presses an lhs stands for, as the tree names keys, with `<leader>` /
-- `<localleader>` spelled out: ("<leader>e", " ") -> { "space", "e" }.
function M.key_presses(lhs, leader, localleader)
  local out, i = {}, 1
  while i <= #lhs do
    local close = lhs:sub(i, i) == "<" and lhs:find(">", i + 1, true)
    if close then
      local name = lhs:sub(i + 1, close - 1)
      local lead = ({ leader = leader or "\\", localleader = localleader or "\\" })[name:lower()]
      if lead then
        for c in lead:gmatch(".") do out[#out + 1] = key_name(c) end
      else
        out[#out + 1] = key_name(name)
      end
      i = close + 1
    else
      out[#out + 1] = key_name(lhs:sub(i, i))
      i = i + 1
    end
  end
  return out
end

-- Run what a saved mapping did.
local function call_original(map)
  if map.callback then return map.callback() end
  local keys = vim.api.nvim_replace_termcodes(map.rhs or "", true, true, true)
  vim.api.nvim_feedkeys(keys, map.noremap == 1 and "n" or "m", false)
end

M.originals = {}

-- Where the mod keeps this tab's files: the cache directory it gave
-- start(tab, cache). Nothing is written when the mod did not start this nvim.
-- The tab's id is made safe for a file name (a remote tab's id carries a
-- machine prefix), the way the mod does it (path.js `safeName`).
local function tab_file(name)
  local dir, tab = vim.g.tmr_nvim_cache, vim.g.tmr_nvim_tab
  if type(dir) ~= "string" or dir == "" or tab == nil or tab == "" then return nil end
  local safe = tostring(tab):gsub("[^A-Za-z0-9_-]", "-")
  return vim.fs.joinpath(dir, name .. "-" .. safe .. ".json")
end

-- What this nvim tells the tab's tree: `<cache>/state-<tab>.json`.
function M.state_path() return tab_file("state") end

-- What this nvim asks the mod: `<cache>/request-<tab>.json`.
function M.request_path() return tab_file("request") end

-- Writes `text` to `path` through a temp file and a rename, so a reader never
-- sees half of it. On Windows a process holding the file open (a reader, a
-- virus scanner) fails the rename for a moment: retried.
local function write_atomic(path, text)
  local dir = vim.fs.dirname(path)
  if dir ~= "" then pcall(vim.fn.mkdir, dir, "p") end
  local tmp = path .. ".tmp"
  if not pcall(vim.fn.writefile, { text }, tmp) then return false end
  local tries = vim.fn.has("win32") == 1 and 4 or 1
  for attempt = 1, tries do
    if uv.fs_rename(tmp, path) then return true end
    if attempt < tries then uv.sleep(20) end
  end
  uv.fs_unlink(tmp)
  return false
end

-- The tree, on the current file (`reveal`), or shown on it and hidden when it
-- shows (`toggle`). No process: the request goes into the request file, which
-- the mod watches. `n` counts the requests, so the mod sees every one, even
-- two of the same verb in a row.
function M.request(verb)
  local path = M.request_path()
  if not path then return end
  local n = 0
  local read, lines = pcall(vim.fn.readfile, path)
  if read then
    local ok, decoded = pcall(vim.json.decode, table.concat(lines, "\n"))
    if ok and type(decoded) == "table" and type(decoded.n) == "number" then n = math.floor(decoded.n) end
  end
  if not write_atomic(path, vim.json.encode({ n = n + 1, verb = verb })) then
    vim.notify("tmr-nvim: could not write " .. path, vim.log.levels.ERROR)
  end
end

function M.reveal() M.request("reveal") end

function M.toggle() M.request("toggle") end

-- What this nvim tells the tab's tree, in one JSON file (the state file,
-- which the mod watches): `file` (the current real file), `folder` (the
-- tree's root: nvim's folder, `write_folder`), `tree_key` (its presses, none
-- for no key) and `leader`, `focus` (a stamp from the last FocusGained). Each
-- change rewrites the whole file through a rename, so it is never half read.
M.state = {}

function M.write_state(changes)
  M.state = vim.tbl_extend("force", M.state, changes)
  local path = M.state_path()
  if not path then return end
  write_atomic(path, vim.json.encode(M.state))
end

-- The tree key's presses for the tree (it reads them when it takes the
-- keyboard): ["space", "e"], [] for none.
function M.write_keys(tree_key)
  local presses = tree_key == "" and {} or M.key_presses(tree_key, vim.g.mapleader, vim.g.maplocalleader)
  M.write_state({ tree_key = presses, leader = vim.g.mapleader or "\\" })
end

-- The tree key: show or hide the tree (in nvim mode, what the key did).
local function map_tree_key(lhs, map, plan, get_mode)
  if plan == "take" then M.originals[lhs] = map end
  vim.keymap.set("n", lhs, function()
    if get_mode() == "native" then
      M.toggle()
    elseif M.originals[lhs] then
      call_original(M.originals[lhs])
    end
  end, { desc = "tmr-nvim: Files, show/hide" .. (map.desc and (" (" .. map.desc .. ")") or "") })
end

-- Take over the keys: the tree key (see the top), and the other explorer
-- keys that open a known explorer. Runs after the person's config (VimEnter,
-- and again once LazyVim's VeryLazy maps exist); a key already ours is left
-- as it is.
function M.remap_explorer_keys(get_mode, tree_key)
  get_mode = get_mode or M.tree_mode
  tree_key = tree_key or M.tree_key or M.DEFAULT_TREE_KEY
  if tree_key ~= "" then
    local map = vim.fn.maparg(tree_key, "n", false, true)
    local plan = M.tree_key_plan(map, vim.tbl_isempty(map) and vim.fn.mapcheck(tree_key, "n") ~= "")
    if plan == "take" or plan == "map" then map_tree_key(tree_key, map, plan, get_mode) end
  end
  M.write_keys(tree_key)
  for _, lhs in ipairs(M.REVEAL_KEYS) do
    local map = vim.fn.maparg(lhs, "n", false, true)
    if lhs ~= tree_key and not ours(map) then
      if M.is_explorer(map) then
        M.originals[lhs] = map
        vim.keymap.set("n", lhs, function()
          if get_mode() == "native" then
            M.reveal()
          else
            call_original(M.originals[lhs])
          end
        end, { desc = "tmr-nvim: Files (" .. (map.desc or "explorer") .. ")" })
      end
    end
  end
end

-- Real paths: the tree works with them (/private/tmp, not /tmp).
local function real(path)
  return uv.fs_realpath(path) or vim.fn.resolve(vim.fn.fnamemodify(path, ":p"))
end

-- The current file for the tree to follow (real files only).
-- A main window on something that isn't a file (`:help`, a terminal, a new
-- buffer) has no current file: the tree keeps its selection and the pane
-- header offers no Preview. A floating window (a picker, a hover) or an
-- explorer beside the file changes nothing: the file is still on screen.
local function is_explorer_ft(ft)
  return ft == "netrw" or ft == "neo-tree" or ft == "NvimTree" or ft:find("^snacks_picker") ~= nil or ft == "snacks_layout_box"
end

local function write_current()
  if vim.api.nvim_win_get_config(0).relative ~= "" or is_explorer_ft(vim.bo.filetype) then return end
  local name = vim.api.nvim_buf_get_name(0)
  local file = (name ~= "" and vim.bo.buftype == "" and vim.fn.filereadable(name) == 1) and real(name) or vim.NIL
  if file == M.state.file then return end
  M.write_state({ file = file })
end

-- nvim's folder for the tree: its global cwd, moved by `:cd` or an aim
-- (`aim.lua`), not by `:lcd`, `:tcd` or `autochdir`.
local function write_folder()
  M.write_state({ folder = real(vim.fn.getcwd(-1, -1)) })
end

-- Whether an explorer window is already on screen.
function M.explorer_shown()
  for _, win in ipairs(vim.api.nvim_list_wins()) do
    if is_explorer_ft(vim.bo[vim.api.nvim_win_get_buf(win)].filetype) then return true end
  end
  return false
end

-- `tree = "nvim"`: open the explorer the person's keys open, once this
-- nvim's window is attached; nvim's own `:Explore` if there is none.
function M.explore_on_ui()
  vim.api.nvim_create_autocmd("UIEnter", {
    once = true,
    callback = vim.schedule_wrap(function()
      if M.explorer_shown() then return end
      for _, lhs in ipairs(M.EXPLORER_KEYS) do
        local map = M.originals[lhs] or vim.fn.maparg(lhs, "n", false, true)
        if M.is_explorer(map) then return call_original(map) end
      end
      pcall(vim.cmd, "Lexplore")
    end),
  })
  return 1
end

function M.setup()
  write_folder()
  local group = vim.api.nvim_create_augroup("tmr-nvim-app", { clear = true })
  vim.api.nvim_create_autocmd("DirChanged", { group = group, pattern = "global", callback = write_folder })
  vim.api.nvim_create_autocmd("BufEnter", { group = group, callback = write_current })
  -- A rename of the current file (the tree's `r`, done in a helper window)
  -- and a new file's first `:w`: written once back in the person's window.
  vim.api.nvim_create_autocmd({ "BufFilePost", "BufWritePost" }, {
    group = group,
    callback = function() vim.schedule(write_current) end,
  })
  -- The window gave this nvim the keyboard (the terminal's focus report):
  -- tell the app's tree, which can't see the keyboard leave it.
  vim.api.nvim_create_autocmd("FocusGained", {
    group = group,
    callback = function() M.write_state({ focus = tostring(uv.hrtime()) }) end,
  })
  M.tree_key = M.settings().tree_key or M.DEFAULT_TREE_KEY
  M.remap_explorer_keys()
  vim.api.nvim_create_autocmd("User", {
    group = group,
    pattern = "VeryLazy",
    callback = function() M.remap_explorer_keys() end,
  })
  -- The file nvim was started with was entered before this ran (BufEnter
  -- fires for it earlier), so it is written now; and again once the plugins
  -- have opened whatever they open at start.
  write_current()
  vim.api.nvim_create_autocmd("User", {
    group = group,
    pattern = "VeryLazy",
    callback = function() vim.schedule(write_current) end,
  })
end

return M
