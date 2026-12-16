-- The temporary buffer for a message to an agent, the way git opens an editor
-- for a commit message. The mod starts a Neovim of its own with this module:
--   :wq   the text is left in `out` for the mod to send
--   :q!   nothing is left behind, which is a cancel
-- Quitting a buffer that was never written cancels as well, and so does
-- quitting one with unsaved changes (a :q! after a :w and more edits).
local M = {}

function M.start(out)
  local written = false
  local group = vim.api.nvim_create_augroup("TmrCompose", { clear = true })
  vim.api.nvim_create_autocmd("BufWritePost", {
    group = group,
    buffer = 0,
    callback = function() written = true end,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", {
    group = group,
    callback = function()
      if not written or vim.bo.modified then return end
      pcall(vim.fn.writefile, vim.api.nvim_buf_get_lines(0, 0, -1, false), out)
    end,
  })
  vim.bo.filetype = "markdown"
  vim.bo.swapfile = false
  vim.bo.backup = false
  vim.bo.undofile = false
  vim.wo.wrap = true
  vim.wo.linebreak = true
  vim.o.laststatus = 2
  vim.o.statusline = " Compose   :wq send   :q! cancel"
end

return M
