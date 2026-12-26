# Free code signing with SignPath Foundation

[SignPath Foundation](https://signpath.org/foundation) issues **free, publicly trusted code-signing
certificates for open-source projects**. Once the repository is public and the GitHub Actions
workflow has been approved, every installer built by CI can be signed automatically — removing the
"Unknown publisher" / SmartScreen warning for users who download `Saral Download Manager Setup.exe`.

Requirements of the Foundation:

| Requirement | Status in this repository |
| --- | --- |
| Public source code on GitHub | Ready — publish with the commands below |
| OSI-approved license | `LICENSE` (MIT) |
| Reproducible build in public CI | `.github/workflows/windows-installer.yml` builds the installer on `windows-latest` from source |
| Build tools pinned | FFmpeg + rcedit downloads pinned by version and verified by SHA-256 in the workflow |
| Signing configuration | `.signpath/artifact-configurations/installer.xml` (slug `installer`) |

Signing is optional in the workflow: while the `SIGNPATH_API_TOKEN` secret is missing, the build
runs normally and uploads an **unsigned** installer. As soon as the secret exists, the same workflow
submits the installer to SignPath, waits for the signed file, verifies its signature and uploads a
`signed-installer` artifact.

## 1. Publish the repository (public)

The project is already initialised as a local git repository with the first commit. Sign in to
GitHub once, then create the public repository and push:

```powershell
cd "D:\project software\saral-download-manager"
gh auth login                                   # choose GitHub.com → HTTPS → login with browser
gh repo create saral-download-manager --public --source . --remote origin --push
```

No GitHub CLI? Create an empty public repository named `saral-download-manager` on github.com, then:

```powershell
git remote add origin https://github.com/<your-account>/saral-download-manager.git
git push -u origin main
```

Check what gets published: `node_modules/`, `release/`, `build/`, `data/`, `extension/unpacked/`,
`extension/dist/`, `extension/key.pem` and `tools/rcedit-x64.exe` are excluded by `.gitignore`.
The CRX signing key (`extension/key.pem`) is a secret and must never be pushed.

## 2. Apply to SignPath Foundation

1. Open <https://signpath.org/foundation> and choose **Apply for free code signing**.
2. Sign in with GitHub (the account that owns the repository).
3. Project details:
   - Repository: `https://github.com/<your-account>/saral-download-manager`
   - License: MIT
   - Build system: GitHub Actions — workflow `.github/workflows/windows-installer.yml`
   - Artifact to sign: `Saral Download Manager Setup.exe` (NSIS installer)
4. SignPath reviews the project and, when approved, creates an organization and project for it and
   enables the GitHub trusted build system.

Typical review time is a few days; the application is free.

## 3. Configure the SignPath portal

After approval, in the SignPath web portal:

1. **Trusted Build Systems → GitHub.com**: connect the repository.
2. **Artifact Configurations**: create one with slug **`installer`** and paste the contents of
   `.signpath/artifact-configurations/installer.xml` (GitHub uploads artifacts as ZIP files, so the
   config wraps a `<pe-file>` in `<zip-file>` and signs it with `<authenticode-sign/>`).
3. **Signing Policies**: use the policies SignPath created for the project — typically
   `test-signing` (auto-approved, for trying the pipeline) and `release-signing` (manual approval or
   origin verification; SignPath Foundation projects usually need a manual click per release).
4. **API token**: create an API token for a user with submitter permission in the project and copy
   the organization ID, project slug and signing policy slug from the portal.

## 4. Add the GitHub secret and variables

Repository → **Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `SIGNPATH_API_TOKEN` | the API token from SignPath |
| Variable | `SIGNPATH_ORGANIZATION_ID` | organization ID shown in SignPath |
| Variable | `SIGNPATH_PROJECT_SLUG` | project slug (for example `saral-download-manager`) |
| Variable | `SIGNPATH_SIGNING_POLICY_SLUG` | `test-signing` for a dry run, then `release-signing` |

The artifact configuration slug (`installer`) is fixed in the workflow.

## 5. Build and sign

- Dry run: **Actions → Windows installer → Run workflow** (main branch). Approve the request in the
  SignPath portal if your policy requires it. Download the **`signed-installer`** artifact.
- Release: push a tag, for example:

  ```powershell
  git tag v1.0.0
  git push origin v1.0.0
  ```

  The workflow builds, tests, packages, signs and uploads `signed-installer`.

Verify locally after downloading the artifact:

```powershell
Get-AuthenticodeSignature ".\Saral Download Manager Setup.exe" | Format-List Status, StatusMessage, @{n='Signer';e={$_.SignerCertificate.Subject}}
```

`Status` must be `Valid` and the signer will be SignPath Foundation's certificate.

## Notes

- The local `npm run installer` still builds an unsigned copy for development; only CI-submitted
  artifacts are signed.
- SmartScreen reputation builds with downloads; SignPath Foundation certificates are publicly
  trusted, so new releases should no longer show "Unknown publisher". If Windows SmartScreen still
  shows a warning for a brand-new file, choose **More info → Run anyway** until reputation accrues.
- SignPath's policies may require the workflow to run on a protected branch or require manual
  approval for `release-signing`; follow the instructions in the portal.
- Do not commit API tokens, `extension/key.pem`, or signed personal copies of the installer.

Attribution required by the Foundation (already added to the README):
*Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by
[SignPath Foundation](https://signpath.org/).*
