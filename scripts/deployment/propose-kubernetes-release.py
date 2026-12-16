"""Open a single GitOps release for the two audited BYOS staging images."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


INFRA = "bleu/bleu-infra"
SOURCE = "bleu/byos-service-ts"
APPLICATION = "byos-avax-staging"
RELEASE = Path("deployments/hetzner-atual") / APPLICATION / "release.values.yaml"


def release_values(service, admin, revision, run):
    if any(not re.fullmatch(r"sha256:[a-f0-9]{64}", digest) for digest in (service, admin)):
        raise ValueError("Both BYOS images must be pinned by digest")
    if not re.fullmatch(r"[a-f0-9]{40}", revision) or not re.fullmatch(r"[1-9][0-9]*", run):
        raise ValueError("BYOS release requires a valid source commit and run")
    return (
        "images:\n"
        f"  service: ghcr.io/{SOURCE}@{service}\n"
        f"  admin: ghcr.io/{SOURCE}-admin@{admin}\n"
        f"# source-run: {run}\n"
        f"# source-revision: {revision}\n"
    )


def run_command(directory, *args):
    return subprocess.run(args, cwd=directory, check=True, text=True, stdout=subprocess.PIPE, timeout=60).stdout


def propose(infra, service, admin, revision, run):
    desired = release_values(service, admin, revision, run)

    def git(*args):
        return run_command(infra, "git", *args)

    def gh(*args):
        return run_command(infra, "gh", *args)

    git("fetch", "origin", "main")
    git("switch", "--detach", "FETCH_HEAD")
    current = (infra / RELEASE).read_text()
    previous = re.findall(r"^# source-run: ([1-9][0-9]*)$", current, re.MULTILINE)
    if len(previous) != 1:
        raise ValueError("No bootstrapped Avalanche staging release")
    if int(previous[0]) >= int(run):
        print("Avalanche staging already has this release or a newer one")
        return

    branch = f"joao/infra-{APPLICATION}-{revision[:12]}-{service[7:19]}-{admin[7:19]}"
    existing = gh("pr", "list", "--repo", INFRA, "--base", "main", "--head", branch,
                  "--state", "all", "--json", "number")
    if json.loads(existing):
        print("Avalanche staging already has a proposal for these images")
        return

    title = f"chore: release {APPLICATION}"
    if git("ls-remote", "--heads", "origin", branch).strip():
        git("fetch", "origin", branch)
        if git("show", f"FETCH_HEAD:{RELEASE}") != desired:
            raise ValueError("Existing release branch contains different images")
    else:
        (infra / RELEASE).write_text(desired)
        git("add", "--", str(RELEASE))
        git("-c", "user.name=João Victor Assis da Silveira", "-c", "user.email=joao@bleu.studio",
            "commit", "-m", title)
        git("push", "origin", f"HEAD:refs/heads/{branch}")

    marker = json.dumps({"revision": revision, "digest": service, "admin_digest": admin, "run": int(run)},
                        separators=(",", ":"))
    body = (
        "Promote the audited ARM64 service and admin images together for Avalanche staging.\n\n"
        f"Source workflow run https://github.com/{SOURCE}/actions/runs/{run}\n\n"
        f"<!-- {APPLICATION}-auto-release-v1 {marker} -->\n"
    )
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as output:
        output.write(body)
        output.flush()
        print(gh("pr", "create", "--repo", INFRA, "--base", "main", "--head", branch,
                 "--title", title, "--body-file", output.name).strip())


def main():
    if os.environ["GITHUB_REF"] != "refs/heads/main":
        raise ValueError("BYOS Kubernetes releases require main")
    infra, digests = (Path(arg).resolve() for arg in sys.argv[1:])
    service, admin = ((digests / f"{component}.digest").read_text().strip() for component in ("service", "admin"))
    propose(infra, service, admin, os.environ["GITHUB_SHA"], os.environ["GITHUB_RUN_ID"])


if __name__ == "__main__":
    main()
