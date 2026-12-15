-- Registers the :Tmr user command and its :Herdr alias (deferred require).
-- setup() re-registers idempotently, covering eager, lazy, and mod-injected
-- installs alike.
require("tmr-nvim.commands").register()
