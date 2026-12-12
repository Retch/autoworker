"""Print an Autoworker worker policy derived from a Podman vendor seccomp profile."""
import json
import sys


def main():
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 deploy/worker-seccomp.py <vendor-profile>")
    with open(sys.argv[1], encoding="utf-8") as source:
        profile = json.load(source)
    if profile.get("defaultAction") not in {"SCMP_ACT_ERRNO", "SCMP_ACT_KILL", "SCMP_ACT_KILL_PROCESS"}:
        raise SystemExit("Use a default-deny Podman seccomp profile.")

    narrow = {"unshare", "pidfd_open"}
    unused = {
        "bpf", "fsconfig", "fsmount", "fsopen", "fspick", "mount", "mount_setattr",
        "move_mount", "open_tree", "pivot_root", "setns", "umount", "umount2",
    }
    rules = []
    for rule in profile["syscalls"]:
        # Do not let the additional capability select broader vendor allow rules.
        if rule["action"] == "SCMP_ACT_ALLOW" and "CAP_SYS_ADMIN" in rule.get("includes", {}).get("caps", []):
            continue
        names = [name for name in rule["names"] if name not in narrow and name not in unused]
        if names:
            rules.append({**rule, "names": names})
    for name, argument, value in [("unshare", 0, 0x20000000), ("pidfd_open", 1, 0)]:
        rules.append({
            "names": [name],
            "action": "SCMP_ACT_ALLOW",
            "args": [{"index": argument, "value": value, "op": "SCMP_CMP_EQ"}],
        })
    profile["syscalls"] = rules
    print(json.dumps(profile, indent=2))


if __name__ == "__main__":
    main()
