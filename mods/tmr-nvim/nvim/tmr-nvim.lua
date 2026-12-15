-- tmr-nvim's Neovim side: <leader>e toggles the tab's Neovim pane with the Files panel, <leader>E
-- reveals the current file in Files. Both ask the Herdr app, so `herdr-app` must be on PATH.
--
-- Load it by adding this folder to Neovim's runtimepath, for example in your init.lua:
--   vim.opt.runtimepath:append(vim.fn.expand("~/.config/herdr-app/mods/tmr-nvim/nvim"))

if vim.g.loaded_tmr_nvim then return end
vim.g.loaded_tmr_nvim = true

local function herdr(command)
  return function()
    vim.fn.jobstart({ "herdr-app", "do", command }, { detach = true })
  end
end

vim.keymap.set("n", "<leader>e", herdr("tmr-nvim.toggle"), { desc = "Toggle the tab's Neovim pane and Files" })
vim.keymap.set("n", "<leader>E", herdr("tmr-nvim.reveal"), { desc = "Reveal this file in Files" })
