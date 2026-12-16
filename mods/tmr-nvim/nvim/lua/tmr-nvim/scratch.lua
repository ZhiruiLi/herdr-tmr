-- The space's scratch notes, for a Neovim the person started themselves in a
-- Herdr terminal (the mod's own nvim opens them through the mod's command):
-- one Markdown file per space in ~/.config/tmr-nvim/scratch, named after the
-- space and its id. It is the file `tmr-nvim.scratch` (alt-m) opens, found
-- the way the mod finds it (scratch.js `scratchFile`).
local hc = require("tmr-nvim.hc")

local M = {}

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

return M
