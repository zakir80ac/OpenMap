#!/usr/bin/env bash
# REQ-INT-018 — boots a built appliance image the way a hypervisor would and checks that the stack came up, with the
# VM cut off from every outside network (QEMU user networking with restrict=on: only the forwarded ports reach it).
# Run on a Linux host with KVM, qemu-system-x86_64, qemu-img, cloud-localds (cloud-image-utils), ssh and curl:
#   deploy/appliance/boot-check.sh dist/appliance/openmap-<version>.qcow2
# The image itself is not changed: the VM runs on a throwaway overlay. Like an operator's hypervisor, a cloud-init
# seed gives the VM an operator account (a key made for this check only) and its public host name (localhost, so
# the forwarded ports are the public URLs). It writes PASS or FAIL per check to the report and exits non-zero on any
# FAIL; secrets are never printed, only whether each one was regenerated.
#   OPENMAP_BOOT_WORKDIR     scratch directory (default: a new temporary one)
#   OPENMAP_BOOT_REPORT      report file (default: <workdir>/report.txt)
#   OPENMAP_BOOT_MEMORY_MB   VM memory (default 12288)
#   OPENMAP_BOOT_CPUS        VM CPUs (default: the host's)
#   OPENMAP_BOOT_TIMEOUT_S   how long the stack may take to become ready (default 2700)
#   OPENMAP_BOOT_SSH_PORT    host port forwarded to the VM's SSH (default 2222)
#   OPENMAP_BOOT_USER        the account the seed creates for the check (default appliance-admin)
#   CONSOLE_PORT API_PORT KEYCLOAK_PORT   the stack's ports, forwarded one to one (defaults 3000 4000 8080)
set -euo pipefail

image="${1:?usage: boot-check.sh <appliance.qcow2>}"
work="${OPENMAP_BOOT_WORKDIR:-$(mktemp -d)}"
report="${OPENMAP_BOOT_REPORT:-$work/report.txt}"
memory="${OPENMAP_BOOT_MEMORY_MB:-12288}"
cpus="${OPENMAP_BOOT_CPUS:-$(nproc)}"
timeout_s="${OPENMAP_BOOT_TIMEOUT_S:-2700}"
ssh_port="${OPENMAP_BOOT_SSH_PORT:-2222}"
console_port="${CONSOLE_PORT:-3000}"
api_port="${API_PORT:-4000}"
keycloak_port="${KEYCLOAK_PORT:-8080}"
# The account the seed creates. Not "operator": Ubuntu already has a group by that name, and cloud-init then fails
# to create the user (and the rest of its network stage).
admin_user="${OPENMAP_BOOT_USER:-appliance-admin}"
public_host=localhost
loopback=127.0.0.1
poll_s=10
probe_s=5
# The keys first boot must replace (openmap-firstboot.sh); a value equal to .env.example's is a default left in place.
secret_keys="POSTGRES_PASSWORD CLICKHOUSE_PASSWORD MEILI_MASTER_KEY KEYCLOAK_ADMIN_PASSWORD SUPERSET_SECRET_KEY SUPERSET_ADMIN_PASSWORD DNS_LAB_TSIG_SECRET"
compose_files="-f docker-compose.yml -f docker-compose.apps.yml -f docker-compose.airgap.yml"
# service|state|health|exit code: the health is empty for a service without a check.
ps_format='"{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}"'

mkdir -p "$work" "$(dirname "$report")"
: > "$report"
failed=0
log() { printf '{"msg":"%s"}\n' "$1"; }
record() { printf '%s  %s\n' "$1" "$2" | tee -a "$report"; [ "$1" = PASS ] || failed=1; }

log "seeding the VM: operator key and public host"
rm -f "$work/operator" "$work/operator.pub"
ssh-keygen -q -t ed25519 -N '' -f "$work/operator"
cat > "$work/user-data" <<EOF
#cloud-config
users:
  - name: $admin_user
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys: ["$(cat "$work/operator.pub")"]
write_files:
  - path: /etc/openmap/firstboot.env
    permissions: "0644"
    content: |
      OPENMAP_PUBLIC_HOST=$public_host
      CONSOLE_PORT=$console_port
      API_PORT=$api_port
      KEYCLOAK_PORT=$keycloak_port
EOF
printf 'instance-id: openmap-boot-check\nlocal-hostname: openmap\n' > "$work/meta-data"
cloud-localds "$work/seed.iso" "$work/user-data" "$work/meta-data"
qemu-img create -q -f qcow2 -F qcow2 -b "$(realpath "$image")" "$work/boot.qcow2"

log "booting $(basename "$image") with no outside network"
forwards="hostfwd=tcp:$loopback:$ssh_port-:22"
for port in "$console_port" "$api_port" "$keycloak_port"; do forwards="$forwards,hostfwd=tcp:$loopback:$port-:$port"; done
qemu-system-x86_64 -enable-kvm -cpu host -m "$memory" -smp "$cpus" \
  -drive "file=$work/boot.qcow2,if=virtio" -drive "file=$work/seed.iso,if=virtio,format=raw" \
  -nic "user,model=virtio-net-pci,restrict=on,$forwards" \
  -display none -serial "file:$work/serial.log" -daemonize -pidfile "$work/qemu.pid"
trap 'kill "$(cat "$work/qemu.pid")" 2>/dev/null || true' EXIT

# ssh to the operator account; extra client options (-q, -v) come first.
operator_ssh() {
  ssh -i "$work/operator" -p "$ssh_port" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ConnectTimeout="$probe_s" -o BatchMode=yes "$@"
}
vm() { operator_ssh -q "$admin_user@$loopback" "$@"; }
compose() { vm "sudo sh -c 'cd /opt/openmap && set -a && . ./appliance.env && set +a && docker compose $compose_files $*'"; }

diagnose() {
  log "diagnostics"
  # Each probe may fail (that is often why we are here): none of them may end the script before the rest are written.
  set +e
  {
    echo "== serial console"; tail -n 80 "$work/serial.log" 2>/dev/null
    echo "== ssh"; operator_ssh -v "$admin_user@$loopback" true 2>&1 | tail -n 15
    echo "== units"; vm 'sudo systemctl --no-pager status openmap-firstboot.service openmap.service' 2>&1 | tail -n 40
    echo "== journal"; vm 'sudo journalctl --no-pager -u openmap-firstboot.service -u openmap.service' 2>&1 | tail -n 60
    echo "== compose ps"; compose "ps -a --format $ps_format" 2>&1
    echo "== compose logs"; compose "logs --no-color --tail 20" 2>&1 | tail -n 200
  } > "$work/diagnostics.txt"
  # The boot's own story, for when SSH is what failed: cloud-init, sshd and the units, as the serial console told it.
  grep -aiE 'cloud-init|ci-info|ssh|openmap|failed|error' "$work/serial.log" 2>/dev/null | tail -n 60 > "$work/serial.txt"
  set -e
}

log "waiting for the API to be ready"
deadline=$(( $(date +%s) + timeout_s ))
until curl -sf -m "$probe_s" -o /dev/null "http://$loopback:$api_port/readyz"; do
  if [ "$(date +%s)" -gt "$deadline" ]; then
    record FAIL "API ready within ${timeout_s}s"
    diagnose
    exit 1
  fi
  sleep "$poll_s"
done
record PASS "API ready (GET /readyz)"

log "waiting for SSH to the operator account (the hypervisor's cloud-init key)"
until vm true; do
  if [ "$(date +%s)" -gt "$deadline" ]; then
    reason=$(operator_ssh "$admin_user@$loopback" true 2>&1 | tail -n 1 || true)
    keys=$(ssh-keyscan -T "$probe_s" -p "$ssh_port" "$loopback" 2>/dev/null | awk '{print $2}' | sort -u | tr '\n' ' ' || true)
    record FAIL "SSH to the operator account: ${reason:-no answer}; host keys offered: ${keys:-none}"
    diagnose
    exit 1
  fi
  sleep "$poll_s"
done
record PASS "SSH to the operator account set by the hypervisor's cloud-init"

log "waiting for every service to settle"
states=""
until states=$(compose "ps -a --format $ps_format") &&
  ! printf '%s\n' "$states" | grep -qE '\|(created|restarting)\||\|starting\|'; do
  [ "$(date +%s)" -gt "$deadline" ] && break
  sleep "$poll_s"
done
printf '%s\n' "$states" > "$work/services.txt"
# A long-running service is running (and healthy when it has a check); a one-shot job exited 0.
bad=$(awk -F'|' 'NF && (($2 == "running" && $3 != "" && $3 != "healthy") || ($2 == "exited" && $4 != "0") || ($2 != "running" && $2 != "exited"))' "$work/services.txt")
count=$(grep -c . "$work/services.txt" || true)
if [ "$count" -eq 0 ]; then
  record FAIL "no services listed (compose ps on the VM failed)"
elif [ -z "$bad" ]; then
  record PASS "every service running or healthy, every one-shot job exited 0 ($count services)"
else
  record FAIL "services not up: $(printf '%s' "$bad" | tr '\n' ';')"
fi

code=$(curl -s -m "$probe_s" -o /dev/null -w '%{http_code}' "http://$loopback:$console_port/en" || true)
case "$code" in 2??|3??) record PASS "console answers (HTTP $code)" ;; *) record FAIL "console answers (HTTP $code)" ;; esac

issuer=$(curl -sf -m "$probe_s" "http://$loopback:$keycloak_port/realms/openmap/.well-known/openid-configuration" | sed -n 's/.*"issuer":"\([^"]*\)".*/\1/p' || true)
expected="http://$public_host:$keycloak_port/realms/openmap"
if [ "$issuer" = "$expected" ]; then record PASS "Keycloak issuer is the public address set at first boot ($issuer)"
else record FAIL "Keycloak issuer: expected $expected, got ${issuer:-nothing}"; fi

vm 'sudo test -f /var/lib/openmap/firstboot.done' && record PASS "first boot ran once (marker present)" || record FAIL "first boot marker missing"
for unit in openmap-firstboot.service openmap.service; do
  state=$(vm "systemctl is-active $unit" || true)
  [ "$state" = active ] && record PASS "$unit active" || record FAIL "$unit $state"
done

for key in $secret_keys; do
  same=$(vm "sudo sh -c 'a=\$(grep -m1 \"^$key=\" /opt/openmap/.env); b=\$(grep -m1 \"^$key=\" /opt/openmap/.env.example); [ -n \"\$a\" ] && [ \"\$a\" != \"\$b\" ] && echo regenerated || echo default'" || true)
  [ "$same" = regenerated ] && record PASS "$key regenerated" || record FAIL "$key left at its default"
done
mode=$(vm 'sudo stat -c %a /opt/openmap/.env' || true)
[ "$mode" = 600 ] && record PASS ".env mode 600" || record FAIL ".env mode $mode"

# curl's own exit code, from inside the VM: 0 is a reached internet; ssh failing (255) proves nothing either way.
reach=$(vm "curl -s -m $probe_s -o /dev/null https://download.docker.com; echo \$?" || true)
case "$reach" in
  0) record FAIL "the VM reached the internet (it should have no route)" ;;
  ''|*[!0-9]*) record FAIL "outside network probe did not run in the VM" ;;
  *) record PASS "no outside network from the VM (curl exit $reach): every image came from the appliance" ;;
esac

if [ "$failed" -ne 0 ]; then diagnose; exit 1; fi
log "appliance boot check passed"
