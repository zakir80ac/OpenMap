# VM appliance (REQ-INT-018)

Captured 2026-11-10; image build and boot 2026-12-04.

## What was built

The appliance lives in `deploy/appliance`. The image is Ubuntu Server 24.04 with Docker Engine and its compose plugin.
It holds the air-gap bundle's images, already loaded, and two systemd units.

**Image build:**

- **`openmap-appliance.pkr.hcl`:** a Packer template using the QEMU builder (KVM), from the Ubuntu cloud image.
  - It uses a build-only user from a cloud-init seed, whose password is a per-build variable.
  - It copies the bundle and the appliance files in, then runs `install.sh`.
  - A post-processor converts the image to VMDK (VMware, for an OVA) and VHDX (Hyper-V).
- **`install.sh`:**
  - installs Docker from Docker's apt repository;
  - verifies the bundle's `SHA256SUMS` and loads its images;
  - installs and enables the units;
  - clears the SSH host keys, the machine id and cloud-init state (Packer's shutdown command then locks the build
    user and removes its sudo).

  Nothing starts and no secret exists in the image.

**On the VM:**

- **`openmap-firstboot.sh` / `.service`:** runs once on first boot, before the stack starts.
  - It replaces every development default secret with its own 32-character random value: PostgreSQL, ClickHouse,
    Meilisearch, Keycloak admin, Superset secret and admin, the DNS lab TSIG key. That includes the password inside
    the host-side `POSTGRES_URL`, whose TLS parameters it keeps.
  - It sets the public URLs and the scheduler's TLS SAN to the VM's address.
  - It writes the administrator credentials to a 0600 file, and the console URL to the login banner.
  - A marker file keeps a second boot from changing the secrets of a running stack.
- **`openmap.service`:** the air-gapped compose stack (`docker-compose.airgap.yml`, `pull_policy: never`), started after
  Docker and the first boot.

**Found and fixed:** the air-gap bundle did not carry `deploy/compose/openbao` (init script, policies, agent
configurations). Every bundle built since OpenBao went to production mode (ADR-067) could not have started.
`build-bundle.sh` now copies it.

## Checks

| Check | Result |
| --- | --- |
| `packer init` and `packer validate` (hashicorp/packer 1.11.2, QEMU plugin 1.1.3) | `The configuration is valid.`; `packer fmt -check` clean |
| `sh -n` on `install.sh` and `openmap-firstboot.sh` | clean |
| `tools/appliance/src/firstboot.integration.test.ts` (T-584): the first-boot script run for real in `ubuntu:24.04` against `deploy/compose/.env.example` | 2 passed: 7 distinct random secrets, none a default; `POSTGRES_URL` carries the new password and keeps `sslmode=require`; public URLs and SAN on the appliance's name; `.env` and the credentials file mode 600; a second run changes nothing |

## Built and booted on a KVM runner (2026-12-04)

`.github/workflows/appliance.yml` does the whole path on a GitHub-hosted `ubuntu-latest` runner with `/dev/kvm`.
It runs on changes to the appliance or the bundle, weekly, and on demand:

1. builds the air-gap bundle from the commit (3.2 GB, about 15 minutes);
2. builds the image from it with Packer (QEMU/KVM, `convert_images=false`: the qcow2 is what boots here);
3. boots the image with `deploy/appliance/boot-check.sh` (T-692).

The boot check gives the VM a throwaway overlay and QEMU user networking with `restrict=on`, so only the forwarded
ports reach it and it has no route out. A cloud-init seed, as an operator's hypervisor would give, adds an
`appliance-admin` account with a key made for the check and `OPENMAP_PUBLIC_HOST=localhost`. The check exits non-zero
on any FAIL. It prints no secret, only whether each one was regenerated. The report and the service list are
published as notice annotations, which the public API serves.

**Run [47242557458](https://github.com/zakir80ac/OpenMap/actions/runs/47242557458)** (commit 2b6e8c7; run 47235591168
on e7e4553 passed the same checks), report as published:

```
PASS  API ready (GET /readyz)
PASS  SSH to the operator account set by the hypervisor's cloud-init
PASS  every service running or healthy, every one-shot job exited 0 (24 services)
PASS  console answers (HTTP 307)
PASS  Keycloak issuer is the public address set at first boot (http://localhost:8080/realms/openmap)
PASS  first boot ran once (marker present)
PASS  openmap-firstboot.service active
PASS  openmap.service active
PASS  POSTGRES_PASSWORD regenerated
PASS  CLICKHOUSE_PASSWORD regenerated
PASS  MEILI_MASTER_KEY regenerated
PASS  KEYCLOAK_ADMIN_PASSWORD regenerated
PASS  SUPERSET_SECRET_KEY regenerated
PASS  SUPERSET_ADMIN_PASSWORD regenerated
PASS  DNS_LAB_TSIG_SECRET regenerated
PASS  .env mode 600
PASS  no outside network from the VM (curl exit 6): every image came from the appliance
```

**Services:**
- Running and healthy: api, clickhouse, keycloak, meilisearch, memgraph, openbao, pgtde-agent, postgres, valkey,
  and the certificate and key holders (clickhouse-keys, meili-certs, memgraph-certs, openbao-certs, valkey-certs).
- Running, with no health check: bsm-engine, console, otel-collector, prometheus, reconciler, scheduler, superset.
- One-shot jobs, each exited 0: migrate, openbao-init, openbao-keys.

The CPU LLM profile is not part of the appliance's default start, and this bundle carried no GGUF.

**Found and fixed on the way:**

| What failed | Cause | Fix |
| --- | --- | --- |
| Packer's `templatefile` path doubled | resolved relative to the template directory | `abspath()` |
| Bundle upload: "Not a directory" | a file provisioner uploads into a directory that must exist | a `mkdir` provisioner first |
| `install.sh` looked for `openmap-images-24.04.5 LTS (Noble Numbat).tar.gz` | sourcing `/etc/os-release` replaced `VERSION` | the codename is read in a subshell |
| `packer init` failed with no log | GitHub API limit on anonymous plugin downloads | the job's token, three attempts, logged |
| Build timed out halting the VM | `install.sh` had already removed the build user's sudo | Packer's shutdown command seals the user and halts in one root shell |
| SSH refused the seeded key; cloud-init network stage failed | Ubuntu has an `operator` group, so a user of that name cannot be created | the account is `appliance-admin`; the README warns against `operator` |
| **Security:** a failed first boot could have left the stack to start on the development defaults | `openmap.service` was only ordered after first boot | it now `Requires` the first-boot unit and refuses to start without its marker |
