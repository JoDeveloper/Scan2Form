import path from 'path';
import { spawnSync } from 'child_process';

// Node's chmod does not set Windows DACLs. Use the system's Windows
// PowerShell with a fixed program and pass the literal path separately.
const PRIVATE_DIRECTORY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:SCAN2FORM_TEMP_DIRECTORY
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$user = $identity.User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$trusted = @($user, $system, $admins)
# System directories can belong to the Windows Modules Installer service.
$installer = [Security.Principal.NTAccount]::new('NT SERVICE\TrustedInstaller')
$trustedParents = $trusted + $installer.Translate([Security.Principal.SecurityIdentifier])
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'

function Read-Acl([string] $target) {
    $item = Get-Item -LiteralPath $target -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Reparse points are not allowed in TEMP_DIR'
    }
    # Read the descriptor directly even when the caller's PowerShell module path differs.
    $acl = $item.GetAccessControl()
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -notin $trustedParents) {
        throw 'Untrusted directory owner'
    }
    return $acl
}

# A writable ancestor could let another account replace the protected root.
$replace = [Security.AccessControl.FileSystemRights]'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
$parent = [IO.Directory]::GetParent($path)
if (!$parent) { throw 'TEMP_DIR cannot be a drive root' }
while ($parent) {
    $acl = Read-Acl $parent.FullName
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$rules.Count) { throw 'Missing parent DACL' }
    foreach ($rule in $rules) {
        if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
        if ($rule.IdentityReference -notin $trustedParents -and $rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $replace)) {
            throw 'Untrusted write access to TEMP_DIR parent'
        }
    }
    $parent = $parent.Parent
}

# Pass the protected DACL at creation. Never rewrite an existing directory.
$security = [Security.AccessControl.DirectorySecurity]::new()
$security.SetAccessRuleProtection($true, $false)
$security.SetOwner($user)
foreach ($sid in $trusted) {
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inherit, 'None', 'Allow'))
}
[IO.Directory]::CreateDirectory($path, $security) | Out-Null

function Assert-Private([string] $target, [bool] $child) {
    $acl = Read-Acl $target
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
    # The root has an explicit owner. Newly created files use the token's
    # default owner, which can be Administrators for an elevated process.
    if ($child) {
        if ($owner -ne $identity.Owner -or $owner -notin $trusted) { throw 'Wrong child file owner' }
    } elseif ($owner -ne $user) {
        throw 'Wrong TEMP_DIR owner'
    }
    if (!$child -and !$acl.AreAccessRulesProtected) { throw 'TEMP_DIR inherits permissions' }
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$rules.Count) { throw 'Missing TEMP_DIR DACL' }
    foreach ($rule in $rules) {
        if ($rule.IdentityReference -notin $trusted -or $rule.AccessControlType -ne 'Allow' -or
            $rule.IsInherited -ne $child -or $rule.FileSystemRights -ne 'FullControl' -or
            (!$child -and ($rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne 'None'))) {
            throw 'TEMP_DIR requires a private inheritable DACL'
        }
    }
}

Assert-Private $path $false
$probe = [IO.Path]::Combine($path, [guid]::NewGuid().ToString('N'))
[IO.File]::Open($probe, 'CreateNew', 'Write').Dispose()
try { Assert-Private $probe $true }
finally { [IO.File]::Delete($probe) }
[Console]::Out.WriteLine('OK')
`;

export function ensureWindowsPrivateDirectory(directory: string): void {
    if (!path.isAbsolute(directory)) throw new Error('TEMP_DIR must be an absolute Windows path');
    const root = process.env.SystemRoot || 'C:\\Windows';
    if (!/^[a-z]:[\\/]/i.test(root)) throw new Error('Invalid Windows system root');
    const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(executable, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PRIVATE_DIRECTORY_SCRIPT,
    ], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 10000,
        env: { ...process.env, SCAN2FORM_TEMP_DIRECTORY: directory },
    });
    if (result.error || result.status !== 0 || result.stdout.trim() !== 'OK') {
        const detail = result.error?.message || result.stderr?.trim().slice(0, 500);
        throw new Error(`Unable to secure Windows TEMP_DIR${detail ? ': ' + detail : ''}`);
    }
}
