# TMR Changes for Herdr Desktop

View the local Git and SVN changes for a UGIT TMR workspace in one Herdr tab.

The mod finds the nearest ancestor `tmr.yml` from the active Herdr space's folder and lists the entries in `projects`. Each path is resolved from the directory containing the manifest. The Git repository that holds the manifest is excluded. A project root declared in the manifest and an independently checked-out repository nested under that root are shown separately.

Select a repository to see its changed files, then select a file to see its diff. The list shows Git branches and ahead/behind counts against the locally known upstream, SVN working-copy root revisions, and per-repository errors. Git previews show staged and working-tree changes separately. Use **Refresh** for an immediate scan. The visible tab also refreshes while the Herdr window is focused.

The mod uses read-only Git and SVN commands against the local checkouts. The TMR manifest is its only UGIT input.

## Requirements

- Herdr Desktop with the Desktop mod API. Verified on version 0.1.21 for Windows.
- A local Windows Herdr space inside a TMR workspace.
- `git` on the path visible to Herdr for Git checkouts. Install `svn` as well for SVN checkouts.

## Install

Run in PowerShell from a clone of this repository:

```powershell
$herdrHome = if ($env:HERDR_APP_HOME) {
    $env:HERDR_APP_HOME
} else {
    Join-Path $env:USERPROFILE '.config\herdr-app'
}
$destination = Join-Path $herdrHome 'mods\tmr-changes'
New-Item -ItemType Directory -Path $destination -Force | Out-Null
Copy-Item -Path '.\mods\tmr-changes\*' -Destination $destination -Recurse -Force
```

Open a Herdr space in the workspace. Press **Ctrl+Shift+P**, search for **TMR Changes**, and select it. Use the same copy command to update the mod after pulling.

You can validate the installation with `herdr-app check $destination`. If `herdr-app` is not on your path, run `herdr-app.exe` from its installation folder.

## Example manifest

In this example `app` and `app/scripts/game` are independent Git checkouts. `app/content` is an SVN working copy.

```yaml
projects:
  - name: App
    path: app
    repoType: git
  - name: Game Scripts
    path: app/scripts/game
    repoType: git
  - name: Content
    path: app/content
    repoType: svn
```

The repository count includes clean checkouts. The file list displays at most 1,000 changed paths per repository. Large previews may be truncated.

## License

This mod is distributed under the [MIT License](LICENSE). The bundled YAML parser, [js-yaml](https://github.com/nodeca/js-yaml) 5.6.0, uses the [MIT License](mods/tmr-changes/vendor/yaml.js-LICENSE). The bundled XML parser, [@rgrove/parse-xml](https://github.com/rgrove/parse-xml) 5.2.0, uses the [ISC License](mods/tmr-changes/vendor/xml.js-LICENSE).
