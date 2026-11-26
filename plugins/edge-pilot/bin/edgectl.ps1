#!/usr/bin/env pwsh
# PowerShell entry of edgectl. PowerShell prefers it over edgectl.cmd, whose cmd.exe would split arguments at | & < >.
if ($MyInvocation.ExpectingInput) { $input | & node "$PSScriptRoot/edgectl" @args } else { & node "$PSScriptRoot/edgectl" @args }
exit $LASTEXITCODE
