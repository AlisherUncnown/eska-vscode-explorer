"""Release automation checks use only owned temporary repositories and fake forge calls."""

import importlib.util
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent


def load(name):
    """Load a command helper without executing its publishing entry point."""
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ReleaseTests(unittest.TestCase):
    """Every filesystem write stays within a uniquely owned playground directory."""

    def setUp(self):
        """Allocate a test directory without altering existing user projects."""
        playground = Path(os.environ.get("ESKA_TEST_ROOT", ROOT.parent / "eska-playground"))
        if not playground.is_absolute() or not playground.is_dir():
            raise RuntimeError("ESKA_TEST_ROOT must name an existing absolute playground directory")
        self.directory = tempfile.TemporaryDirectory(prefix="explorer-release-test-", dir=playground)
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)

    def test_release_requires_matching_changelog(self):
        """A manual version edit cannot silently publish unrelated release notes."""
        module = load("release-version")
        (self.root / "package.json").write_text('{"version":"0.0.0"}')
        self.assertIsNone(module.release_version(self.root))
        (self.root / "package.json").write_text('{"version":"0.1.0"}')
        (self.root / "CHANGELOG.md").write_text("## 0.0.1 (2026-09-18)\n")
        with self.assertRaises(ValueError):
            module.release_version(self.root)
        (self.root / "CHANGELOG.md").write_text("## 0.1.0 (2026-09-18)\n")
        self.assertEqual(module.release_version(self.root), "0.1.0")

    def test_release_plan_recovers_the_missed_version_commit(self):
        """A later push can recover a skipped release without packaging the new tip."""
        module = load("release-plan")

        def git(*args):
            return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

        def commit_version(version):
            (self.root / "package.json").write_text(json.dumps({"version": version}))
            (self.root / "CHANGELOG.md").write_text(f"## {version} (2026-11-18)\n")
            git("add", "package.json", "CHANGELOG.md")
            git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", version)
            return git("rev-parse", "HEAD")

        git("init", "-qb", "main")
        commit_version("0.0.1")
        release_commit = commit_version("0.1.0")
        assets = []

        def run(*args):
            if args[0] == "git":
                return git(*args[1:])
            if args[0] == "gh":
                return json.dumps({"isDraft": False, "assets": assets})
            return "0.1.0"

        from_release = ("0.1.0", release_commit)
        with patch.object(module, "run", side_effect=run):
            self.assertEqual(module.plan(), from_release)
            (self.root / "package.json").write_text('{"version":"0.1.0","description":"later change"}')
            git("add", "package.json")
            git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Later change")
            self.assertNotEqual(git("rev-parse", "HEAD"), release_commit)
            self.assertEqual(module.plan(), from_release)
            git("tag", "v0.1.0", release_commit)
            self.assertEqual(module.plan(), from_release)
            assets.append({"name": "eska-explorer-0.1.0.vsix", "state": "uploaded", "size": 9})
            self.assertEqual(module.plan(), ("", ""))
            git("switch", "--quiet", "--detach", release_commit)
            self.assertEqual(module.plan(), ("0.1.0", ""))

    def test_full_ci_proof_requires_exact_tree_inputs_and_successful_job(self):
        module = load("release-ci-proof")
        baseline, head = "b" * 40, "c" * 40
        repository = {"full_name": module.REPOSITORY}
        pull = {"number": 42, "merge_commit_sha": baseline, "merged_at": "2026-11-18T10:00:00Z",
                "base": {"ref": "main", "repo": repository}, "head": {"sha": head, "repo": repository}}
        run = {"id": 11, "run_attempt": 2, "workflow_id": 7, "path": module.WORKFLOW, "event": "pull_request",
               "conclusion": "success",
               "head_sha": head, "repository": repository, "head_repository": repository, "pull_requests": [],
               "created_at": "2026-11-18T09:00:00Z"}
        steps = [{"name": name, "conclusion": "success"} for name in [
            "Check and compile", "Test the client and install the test editor",
            "Check the packaged extension with real Metadata API and LSP", "Record the tested tree and release inputs"]]
        responses = {
            "actions/workflows/ci.yml": {"id": 7, "path": module.WORKFLOW},
            f"commits/{baseline}/pulls": [pull],
            f"actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha={head}": {"workflow_runs": [run]},
            "actions/runs/11/attempts/2/jobs": {"jobs": [{"name": "check", "conclusion": "success", "steps": steps}]},
        }
        expected = {"tree": "application-tree", "inputs": {"references": "verified-tag", "analyzer": {"sha256": "analyzer-hash"}}}
        proof = expected | {"pull": 42}
        classifier = load("release-pr-check")
        with patch.dict(sys.modules, {"release-pr-check": classifier}), \
                patch.object(classifier, "release_only_tree", return_value=True), \
                patch.object(module, "output", side_effect=[baseline, "application-tree"] * 5), \
                patch.object(module, "evidence", side_effect=lambda _: expected.copy()), \
                patch.object(module, "api", side_effect=responses.__getitem__), \
                patch.object(module, "read_artifact", return_value=proof):
            self.assertTrue(module.baseline_passed(self.root / "inputs.json", "0.1.0"))
            proof["inputs"] = {"references": "other-tag", "analyzer": {"sha256": "analyzer-hash"}}
            self.assertFalse(module.baseline_passed(self.root / "inputs.json", "0.1.0"))
            proof["inputs"] = expected["inputs"]
            proof["tree"] = "other-tree"
            self.assertFalse(module.baseline_passed(self.root / "inputs.json", "0.1.0"))
            proof["tree"] = expected["tree"]
            steps[2]["conclusion"] = "skipped"
            self.assertFalse(module.baseline_passed(self.root / "inputs.json", "0.1.0"))
            steps[2]["conclusion"] = "success"
            run["head_repository"] = {"full_name": "other/eska-vscode-explorer"}
            self.assertFalse(module.baseline_passed(self.root / "inputs.json", "0.1.0"))

    def test_ci_proof_download_verifies_artifact_digest(self):
        module = load("release-ci-proof")
        archive = BytesIO()
        with zipfile.ZipFile(archive, "w") as package:
            package.writestr("proof.json", '{"tree":"tested"}')
        contents = archive.getvalue()
        record = {"expired": False, "name": "explorer-full-ci-2", "size_in_bytes": len(contents), "id": 15,
                  "digest": "sha256:" + hashlib.sha256(contents).hexdigest()}
        with patch.object(module, "api", return_value={"artifacts": [record]}), \
                patch.object(module.subprocess, "check_output", return_value=contents) as request:
            self.assertEqual(module.read_artifact({"id": 11, "run_attempt": 2}), {"tree": "tested"})
            request.assert_called_once_with(("gh", "api", f"repos/{module.REPOSITORY}/actions/artifacts/15/zip"),
                                            timeout=module.API_TIMEOUT_SECONDS)
            record["digest"] = "sha256:" + "0" * 64
            self.assertIsNone(module.read_artifact({"id": 11, "run_attempt": 2}))

    def test_local_execution_cannot_publish(self):
        """A local check must not accidentally open PRs or push branches."""
        module = load("prepare-release")
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "false"}), patch.object(module, "run") as run:
            with self.assertRaises(RuntimeError):
                module.prepare()
            run.assert_not_called()

    def test_no_changes_do_not_create_pr(self):
        """A no-op Knope run stops before contacting the forge or pushing."""
        module = load("prepare-release")
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": module.REPOSITORY}), \
                patch.object(module, "run", side_effect=["", "a" * 40, "", ""]) as run:
            module.prepare()
            self.assertEqual(len(run.call_args_list), 4)

    def test_foreign_staged_changes_are_rejected(self):
        """Only the version and changelog can enter generated release commits."""
        module = load("prepare-release")
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": module.REPOSITORY}), \
                patch.object(module, "run", side_effect=["", "a" * 40, "", "src/extension.ts"]):
            with self.assertRaises(RuntimeError):
                module.prepare()

    @unittest.skipUnless(os.environ.get("KNOPE_TEST_BINARY"), "KNOPE_TEST_BINARY not set")
    def test_pr_branch_creation_and_repeated_run(self):
        """Use real Git branches with a local bare origin; every GitHub call is intercepted."""
        module = load("prepare-release")
        checkout = self.root / "checkout"
        checkout.mkdir()
        origin = self.root / "origin.git"

        def git(*args, cwd=checkout):
            """Keep every Git mutation within this fixture and its local bare origin."""
            return subprocess.check_output(["git", *args], cwd=cwd, text=True, stderr=subprocess.DEVNULL).strip()

        git("init", "-q", "-b", "main")
        git("config", "user.name", "Release test")
        git("config", "user.email", "test@example.invalid")
        for name in ["knope.toml", "package.json", "CHANGELOG.md"]:
            shutil.copyfile(ROOT / name, checkout / name)
        git("add", ".")
        git("commit", "-qm", "feat: Добавлено подключение")
        git("init", "--bare", "-q", str(origin))
        git("remote", "add", "origin", str(origin))
        git("push", "-q", "origin", "main")
        calls = []
        original_run = module.run
        pull_requests = [{"number": 9, "headRefName": "release/eska-explorer-older"}]

        def fake_forge(*args):
            """Delegate only local Git/Knope and record forge actions without contacting GitHub."""
            if args[0] == "gh":
                calls.append(args)
                return json.dumps(pull_requests) if args[1:3] == ("pr", "list") else ""
            if args[0] == "knope":
                return original_run(os.environ["KNOPE_TEST_BINARY"], *args[1:])
            return original_run(*args)

        previous = Path.cwd()
        try:
            os.chdir(checkout)
            with patch.dict(os.environ, {"GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": module.REPOSITORY,
                                        "RUNNER_TEMP": str(self.root)}), patch.object(module, "run", side_effect=fake_forge):
                module.prepare()
                branch = git("branch", "--show-current")
                self.assertTrue(branch.startswith("release/eska-explorer-"))
                self.assertEqual(git("rev-parse", "HEAD"), git("rev-parse", f"refs/heads/{branch}", cwd=origin))
                self.assertEqual(sum(call[1:3] == ("pr", "create") for call in calls), 1)
                self.assertTrue(any(call[1:3] == ("workflow", "run") for call in calls))
                self.assertTrue(any(call[1:4] == ("pr", "close", "9") for call in calls))
                check = load("release-pr-check")
                head = git("rev-parse", "HEAD")
                pull = {"author": {"is_bot": True, "login": "app/github-actions"}, "headRefOid": head,
                        "headRepositoryOwner": {"login": "odineska"}, "isCrossRepository": False}

                def read_release_pr(*args):
                    return json.dumps([pull]) if args[0] == "gh" else original_run(*args)

                with patch.dict(os.environ, {"RELEASE_HEAD_REF": branch, "GITHUB_EVENT_NAME": "workflow_dispatch"}), \
                        patch.object(check, "run", side_effect=read_release_pr):
                    self.assertTrue(check.generated_release_pr())
                    pull["isCrossRepository"] = True
                    self.assertFalse(check.generated_release_pr())
                    pull["isCrossRepository"] = False
                    pull["author"]["is_bot"] = False
                    self.assertFalse(check.generated_release_pr())
                    pull["author"]["is_bot"] = True
                    git("switch", "main")
                    git("merge", "--no-ff", "-m", "Synthetic PR merge", branch)
                    with patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request"}):
                        self.assertTrue(check.generated_release_pr())
                        pull["headRefOid"] = "0" * 40
                        self.assertFalse(check.generated_release_pr())
                pull_requests[:] = [{"number": 10, "headRefName": branch}]
                second = self.root / "second"
                git("clone", "-q", "--branch", "main", str(origin), str(second))
                os.chdir(second)
                module.prepare()
                self.assertEqual(sum(call[1:3] == ("pr", "create") for call in calls), 1)
        finally:
            os.chdir(previous)

    @unittest.skipUnless(os.environ.get("KNOPE_TEST_BINARY"), "KNOPE_TEST_BINARY not set")
    def test_real_knope_versions_notes_and_noop(self):
        """Exercise the actual pinned Rust tool without network access or GitHub publication."""
        for name in ["knope.toml", "package.json", "CHANGELOG.md"]:
            shutil.copyfile(ROOT / name, self.root / name)
        manifest = json.loads((self.root / "package.json").read_text())
        manifest["version"] = "0.1.0"
        (self.root / "package.json").write_text(json.dumps(manifest))

        def run(*args):
            """Execute fixture-local Git/Knope commands and surface complete failures."""
            return subprocess.run(args, cwd=self.root, text=True, capture_output=True, check=True).stdout

        run("git", "init", "-q", "-b", "main")
        run("git", "config", "user.name", "Release test")
        run("git", "config", "user.email", "test@example.invalid")
        run("git", "add", ".")
        run("git", "commit", "-qm", "chore: scaffold")
        run("git", "tag", "v0.1.0")
        binary = os.environ["KNOPE_TEST_BINARY"]
        run(binary, "--validate")
        run(binary, "prepare-release")
        self.assertEqual(run("git", "diff", "--cached", "--name-only").strip(), "")
        run("git", "commit", "--allow-empty", "-qm", "fix(explorer): Исправлено подключение")
        run(binary, "prepare-release")
        self.assertEqual(json.loads((self.root / "package.json").read_text())["version"], "0.1.1")
        self.assertIn("Исправлено подключение", (self.root / "CHANGELOG.md").read_text())
        self.assertIn("### Исправлено", (self.root / "CHANGELOG.md").read_text())
        self.assertNotIn("### Fixes", (self.root / "CHANGELOG.md").read_text())
        self.assertEqual(set(run("git", "diff", "--cached", "--name-only").splitlines()), {"package.json", "CHANGELOG.md"})
        run("git", "commit", "-qm", "chore(release): Подготовлена версия 0.1.1")
        run("git", "tag", "v0.1.1")
        run("git", "commit", "--allow-empty", "-qm", "feat(explorer): Добавлена возможность")
        run(binary, "prepare-release")
        self.assertEqual(json.loads((self.root / "package.json").read_text())["version"], "0.1.2")
        self.assertIn("### Добавлено", (self.root / "CHANGELOG.md").read_text())
        run("git", "commit", "-qm", "chore(release): Подготовлена версия 0.1.2")
        run("git", "tag", "v0.1.2")
        run("git", "commit", "--allow-empty", "-qm", "feat(explorer)!: Изменён контракт")
        run(binary, "prepare-release")
        self.assertEqual(json.loads((self.root / "package.json").read_text())["version"], "0.2.0")
        self.assertIn("### Несовместимые изменения", (self.root / "CHANGELOG.md").read_text())



class VsixReleaseTests(unittest.TestCase):
    def test_verified_vsix_upload_requires_exact_tag_tree(self):
        module = load("release-vsix")
        with tempfile.TemporaryDirectory(dir=ROOT.parent / "eska-playground") as directory:
            candidate = Path(directory) / "eska-explorer-0.1.0.vsix"
            candidate.write_bytes(b"already tested")
            calls = []
            assets = []

            def run(*args):
                calls.append(args)
                if args[:3] == ("gh", "release", "view"):
                    return json.dumps({"isDraft": False, "assets": assets})
                if args == ("git", "rev-parse", "refs/tags/v0.1.0^{tree}"):
                    return "tag-tree"
                if args == ("git", "rev-parse", "HEAD^{tree}"):
                    return tree
                return ""

            with patch.object(module, "run", side_effect=run):
                tree = "different-tree"
                with self.assertRaisesRegex(RuntimeError, "clean release tag tree"):
                    module.publish("0.1.0", candidate)
                tree = "tag-tree"
                module.publish("0.1.0", candidate)
                self.assertEqual(calls[-1][0:5], ("gh", "release", "upload", "v0.1.0", str(candidate)))
                assets.append({"name": candidate.name, "state": "uploaded", "size": candidate.stat().st_size})
                assets[0]["digest"] = "sha256:" + hashlib.sha256(candidate.read_bytes()).hexdigest()
                module.publish("0.1.0", candidate)
                assets[0]["digest"] = "sha256:" + "0" * 64
                with self.assertRaisesRegex(RuntimeError, "Existing VSIX differs"):
                    module.publish("0.1.0", candidate)
            self.assertEqual(sum(call[:3] == ("gh", "release", "upload") for call in calls), 1)
            self.assertFalse(any(call[0] == "bun" for call in calls))


    """Exercise tag provenance, retries and failure ordering without publishing fixtures."""

    def setUp(self):
        """Reuse the owned playground fixture without inheriting unrelated test methods."""
        ReleaseTests.setUp(self)

    def test_existing_asset_skips_build_and_upload(self):
        """A rerun never replaces a successfully published VSIX."""
        module = load('release-vsix')
        release = {'isDraft': False, 'assets': [{'name': 'eska-explorer-0.0.1.vsix', 'state': 'uploaded', 'size': 123}]}
        with patch.object(module, 'run', return_value=json.dumps(release)) as run:
            module.publish('0.0.1')
            self.assertEqual(run.call_count, 1)

    def test_invalid_release_or_asset_stops(self):
        """Drafts, partial uploads and invalid versions require explicit recovery."""
        module = load('release-vsix')
        for release in [{'isDraft': True, 'assets': []}, {'isDraft': False, 'assets': [
                {'name': 'eska-explorer-0.0.1.vsix', 'state': 'starter', 'size': 0}]}]:
            with patch.object(module, 'run', return_value=json.dumps(release)) as run:
                with self.assertRaises(RuntimeError):
                    module.publish('0.0.1')
                self.assertEqual(run.call_count, 1)
        with patch.object(module, 'run') as run:
            for version in ['0.0.0', '../main', '0.1']:
                with self.assertRaises(ValueError):
                    module.publish(version)
            run.assert_not_called()

    def test_upload_follows_successful_build_and_verification(self):
        """API/build/check failures propagate before any asset upload."""
        module = load('release-vsix')
        checker = str(ROOT / 'scripts/check-vsix.py')
        for failed_step in [None, 'install', 'package', checker]:
            calls = []

            def fake_run(*args, cwd=None):
                """Record tool order and inject a failure at a selected build stage."""
                calls.append(args)
                if failed_step and failed_step in args:
                    raise subprocess.CalledProcessError(1, args)
                return json.dumps({'isDraft': False, 'assets': []}) if args[:3] == ('gh', 'release', 'view') else ''

            with patch.dict(os.environ, {'RUNNER_TEMP': str(self.root)}), \
                    patch.object(module, 'stage_tag', return_value=self.root), patch.object(module, 'run', side_effect=fake_run):
                if failed_step:
                    with self.assertRaises(subprocess.CalledProcessError):
                        module.publish('0.0.1')
                    self.assertFalse(any(call[:3] == ('gh', 'release', 'upload') for call in calls))
                else:
                    module.publish('0.0.1')
                    self.assertEqual(calls[-2], ('python3', checker, 'eska-explorer-0.0.1.vsix', '--source', str(self.root)))
                    self.assertEqual(calls[-1][:3], ('gh', 'release', 'upload'))
                    self.assertNotIn('--clobber', calls[-1])

    def test_export_uses_tag_instead_of_newer_head(self):
        """A real Git archive keeps a published version independent of later main commits."""
        module = load('release-vsix')
        checkout = self.root / 'repository'
        checkout.mkdir()

        def git(*args):
            """Modify only this test's temporary repository."""
            return subprocess.check_output(['git', *args], cwd=checkout, text=True, stderr=subprocess.DEVNULL).strip()

        git('init', '-q')
        git('config', 'user.name', 'Release test')
        git('config', 'user.email', 'test@example.invalid')
        (checkout / 'package.json').write_text(json.dumps({'version': '0.0.1', 'name': 'eska-explorer', 'publisher': '1c-tooling'}))
        (checkout / 'source.txt').write_text('tagged source')
        git('add', '.')
        git('commit', '-qm', 'feat: Первая версия')
        git('tag', 'v0.0.1')
        (checkout / 'source.txt').write_text('new main code')
        git('add', '.')
        git('commit', '-qm', 'feat: Следующая версия')
        destination = self.root / 'export'
        destination.mkdir()
        original = module.run
        with patch.object(module, 'run', side_effect=lambda *args: original(*args, cwd=checkout)):
            source = module.stage_tag('0.0.1', destination)
            self.assertEqual((source / 'source.txt').read_text(), 'tagged source')
            self.assertFalse((source / '.git').exists())
            git('tag', 'v0.0.2')
            with self.assertRaises(RuntimeError):
                module.stage_tag('0.0.2', self.root)


class VsixPayloadTests(unittest.TestCase):
    """Validate runtime modules and tagged bytes using the same checker as CI and publication."""

    def setUp(self):
        """Build a small tagged-source fixture independent of the current checkout's version."""
        ReleaseTests.setUp(self)
        self.module = load('check-vsix')
        self.source = self.root / 'source'
        self.source.mkdir()
        manifest = {'name': 'eska-explorer', 'publisher': '1c-tooling', 'version': '0.0.1', 'main': './out/extension.js'}
        self.files = {'package.json': json.dumps(manifest), 'package.nls.json': '{}', 'package.nls.ru.json': '{}',
                      'README.md': 'Tagged README', 'CHANGELOG.md': 'Tagged changes', 'LICENSE': 'License',
                      'docs/setup.md': 'Connection instructions', 'docs/setup.ru.md': 'Подключение',
                      'resources/icons/support/LICENSE': 'Icon license', 'resources/icons/support/NOTICE.md': 'Icon notices',
                      'out/extension.js': 'exports.activate = () => {};',
                      'out/query-designer.js': 'document.body.replaceChildren();',
                      'out/query-designer.css': 'query styles', 'out/properties-context-menu.js': 'properties menu',
                      'out/properties-editing.js': 'properties editor', 'out/rename-review.js': 'rename review runtime',
                      'out/properties-view.css': 'properties styles',
                      'out/progress.css': 'progress rules',
                      'out/rename-review.css': 'rename review styles',
                      'resources/shared/ui.css': '.eska-control { display: flex; }'}
        for name, content in self.files.items():
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding='utf-8')
        self.archive = self.root / 'release.vsix'

    def package(self, removed=None, changed=None, extra=None, compression=zipfile.ZIP_STORED):
        """Create valid ZIP bytes with a deliberate omission, modification or accidental source leak."""
        files = {**self.files, **(changed or {}), **(extra or {})}
        with zipfile.ZipFile(self.archive, 'w', compression=compression) as archive:
            archive.writestr('[Content_Types].xml', '<Types/>')
            archive.writestr('extension.vsixmanifest', '<PackageManifest><Metadata><Identity Publisher="1c-tooling" Id="eska-explorer" Version="0.0.1"/></Metadata></PackageManifest>')
            for name, content in files.items():
                if name != removed:
                    archive.writestr('extension/' + ('LICENSE.txt' if name == 'LICENSE' else name), content)

    def test_query_bundle_is_verified_against_the_tagged_build(self):
        """The compiled constructor and shared styles belong in the runtime payload."""
        self.package()
        self.module.check(self.archive, self.source)

    def test_missing_or_changed_query_bundle_stops_publication(self):
        """Omitting or replacing the compiled constructor must fail verification."""
        name = 'out/query-designer.js'
        self.package(removed=name)
        with self.assertRaisesRegex(AssertionError, r'missing archive files:.*out/query-designer\.js'):
            self.module.check(self.archive, self.source)
        self.package(changed={name: 'different bytes'})
        with self.assertRaisesRegex(AssertionError, r'out/query-designer\.js'):
            self.module.check(self.archive, self.source)

    def test_unexpected_sources_are_reported_by_name(self):
        """A precise file diff makes packaging failures actionable before a release exists."""
        for name in ('src/extension.ts', 'resources/query/expression.mjs'):
            with self.subTest(name=name):
                self.package(extra={name: 'source must not ship'})
                with self.assertRaisesRegex(AssertionError, 'Unexpected archive files:.*' + name):
                    self.module.check(self.archive, self.source)

    def test_reports_docs_and_duplicate_modules_stay_out_of_runtime(self):
        """A generated file existing in the checkout does not make it a runtime dependency."""
        extras = {'docs/measurements/form-colors.json': '{"samples":[]}',
                  'docs/development.md': 'Developer instructions',
                  'out/messages.js': 'Already bundled into extension.js'}
        for name, content in extras.items():
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
            with self.subTest(name=name):
                self.package(extra={name: content})
                with self.assertRaisesRegex(AssertionError, 'Unexpected archive files:.*' + re.escape(name)):
                    self.module.check(self.archive, self.source)
        self.package()
        self.module.check(self.archive, self.source)

    def test_setup_instructions_are_required_in_both_locales(self):
        """Connection errors open these local documents in the installed extension."""
        for name in ('docs/setup.md', 'docs/setup.ru.md'):
            with self.subTest(name=name):
                self.package(removed=name)
                with self.assertRaisesRegex(AssertionError, 'missing archive files:.*' + re.escape(name)):
                    self.module.check(self.archive, self.source)

    def test_support_icon_templates_do_not_ship_but_composites_are_verified(self):
        templates = {f'resources/icons/support/{name}.svg': f'template {name}'
                     for name in ('lock', 'lock_open_right', 'no_encryption')}
        for name, content in templates.items():
            (self.source / name).write_text(content, encoding='utf-8')
        output = 'resources/icons/support/generated/dark/catalog-lock.svg'
        self.files[output] = 'self-contained composite'
        composite = self.source / output
        composite.parent.mkdir(parents=True)
        composite.write_text(self.files[output], encoding='utf-8')
        self.package()
        self.module.check(self.archive, self.source)
        self.package(extra=templates)
        with self.assertRaisesRegex(AssertionError, 'Unexpected archive files:.*support/lock.svg'):
            self.module.check(self.archive, self.source)
        self.package(changed={output: 'incorrect composite'})
        with self.assertRaisesRegex(AssertionError, output):
            self.module.check(self.archive, self.source)

    def test_duplicate_normal_theme_icons_are_rejected(self):
        for name in ('resources/icons/light/catalog.svg',
                     'resources/icons/support/generated/light/catalog-lock.svg'):
            with self.subTest(name=name):
                self.package(extra={name: '<svg/>'})
                with self.assertRaisesRegex(AssertionError, 'Duplicate normal-theme icon assets'):
                    self.module.check(self.archive, self.source)

    def test_compressed_payload_cannot_hide_installed_or_javascript_growth(self):
        """Each budget rejects a real archive independently of its compression ratio."""
        name = 'out/extension.js'
        content = 'const value = "' + 'abcdef' * 4096 + '";'
        (self.source / name).write_text(content)
        self.package(changed={name: content}, compression=zipfile.ZIP_DEFLATED)
        self.assertLess(self.archive.stat().st_size, 4096)
        for metric in ('archive', 'installed', 'javascript'):
            limits = {'archive': 4096, 'installed': 32768, 'javascript': 32768}
            limits[metric] = 1024 if metric == 'archive' else 4096
            with self.subTest(metric=metric), patch.object(self.module, 'SIZE_LIMITS', limits):
                with self.assertRaisesRegex(AssertionError, f'VSIX {metric} size .* exceeds budget'):
                    self.module.check(self.archive, self.source)
        self.module.check(self.archive, self.source)


if __name__ == "__main__":
    unittest.main()
