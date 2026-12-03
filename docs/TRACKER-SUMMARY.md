# OpenMap tracker summary

Generated 2026-12-03T09:52:19.155Z from `tracker/OpenMap-Tracker.xlsx`. Do not edit; run `pnpm tracker report`.

| Status | Count |
| --- | ---: |
| Not started | 0 |
| In progress | 0 |
| Blocked | 33 |
| In review | 2 |
| Done | 180 |
| **Total** | **215** |

## By workstream

| Workstream | Total | Done | In progress | Blocked | % done |
| --- | ---: | ---: | ---: | ---: | ---: |
| CORE | 21 | 21 | 0 | 0 | 100% |
| DISC | 31 | 5 | 0 | 26 | 16% |
| DEP | 5 | 5 | 0 | 0 | 100% |
| CMDB | 42 | 40 | 0 | 2 | 95% |
| IPAM | 7 | 7 | 0 | 0 | 100% |
| DCIM | 10 | 10 | 0 | 0 | 100% |
| BSM | 8 | 8 | 0 | 0 | 100% |
| UI | 37 | 37 | 0 | 0 | 100% |
| AI | 8 | 8 | 0 | 0 | 100% |
| INT | 19 | 14 | 0 | 4 | 74% |
| QA | 6 | 5 | 0 | 1 | 83% |
| PERF | 7 | 7 | 0 | 0 | 100% |
| SEC | 14 | 13 | 0 | 0 | 93% |

## In progress


## Blocked

- REQ-QA-003 · Vendor lab fixtures for every collector family — Needs real vendor equipment or recordings from it (Cisco, Arista, Juniper, Dell iDRAC, HPE iLO, Lenovo, VMware, Hyper-V, Nutanix, Pure, NetApp, Dell EMC, Brocade/MDS, F5, Citrix, A10, APC, Liebert). R-004 forbids fabricated fixtures. Open-source families already have container-lab recordings in packages/testing/fixtures/vendor (checkpoint 24). Waiting on Syed for lab access or recorded transcripts.
- REQ-DISC-001 · Agentless discovery: SNMP v1/v2c/v3 — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Net-SNMP over v1, v2c and v3 captured (v1 path added). Missing: vendor hardware walks (Cisco, Juniper, Arista, HPE/H3C, Fortinet, Palo Alto, Brocade, Dell).
- REQ-DISC-002 · WMI / WinRM Windows discovery — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete (protocol-shaped tests). Needs a recorded WinRM capture from a Windows Server host (licence/evaluation VM) to close; capturing Syed's own Windows 11 PC was not done (it would put personal inventory in the repo).
- REQ-DISC-003 · SSH Linux/Unix discovery — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Recorded fixtures from Ubuntu 24.04, Debian 12, AlmaLinux 9.8, Alpine 3.20 and Amazon Linux 2023 parse (T-300, recaptured with the parts and utilisation sections). Missing: AIX, Solaris, HP-UX (proprietary OS/hardware; the script is Linux-only). Done once Syed confirms the Linux scope or provides Unix hosts.
- REQ-DISC-004 · Device42 agent (Windows, Linux, macOS) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Host agent (Linux/Windows/macOS) with mTLS enrolment via the Node gateway, standing agent job per agent, service installers (systemd, launchd, Windows service), env file OPENMAP_AGENT_ENV_FILE; verified live enrol+report in compose
- REQ-DISC-005 · Hypervisor: VMware vCenter/ESXi — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs a recorded vCenter/ESXi capture (licensed lab or VMware evaluation).
- REQ-DISC-006 · Hypervisor: Hyper-V / SCVMM — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs a recorded Hyper-V / SCVMM capture (Windows Server with Hyper-V).
- REQ-DISC-007 · Hypervisor: KVM / libvirt, oVirt, Proxmox — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. libvirt/QEMU captured (T-315). Missing: oVirt/OLVM engine; Proxmox VE needs its own collector (qm/API, not libvirt).
- REQ-DISC-008 · Hypervisor: Nutanix AHV (Prism) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs a recorded Nutanix Prism capture (CE cluster or vendor lab).
- REQ-DISC-009 · Hypervisor: Oracle VM / OLVM — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs a recorded Oracle VM / OLVM capture.
- REQ-DISC-010 · Cloud: AWS, Azure, GCP, OCI, Alibaba — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs read-only AWS, Azure, GCP, OCI and Alibaba accounts to record API responses.
- REQ-DISC-011 · Kubernetes / OpenShift / Docker — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. kind and K3s captured; new Docker Engine collector captured read-only from Docker Desktop and docker:dind. Missing: OpenShift, EKS, AKS, GKE; Docker engines with TLS client certificates.
- REQ-DISC-012 · IPMI / Redfish out-of-band (iLO, iDRAC, XClarity, CIMC, generic BMC) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete (Redfish now also walks processors, memory, drives, adapters, PSUs and samples power). Needs recorded Redfish/IPMI captures from iLO, iDRAC, XClarity, CIMC (DMTF mockups are not recordings of this collector).
- REQ-DISC-013 · Blade chassis / Cisco UCS / HPE OneView — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs recorded Cisco UCS Manager and HPE OneView captures.
- REQ-DISC-014 · Storage arrays: Pure, NetApp, Dell EMC, HPE, IBM, Hitachi — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs recorded Pure, NetApp, Dell EMC, HPE, IBM and Hitachi array captures.
- REQ-DISC-015 · Fibre Channel fabric: Brocade, Cisco MDS (zones, name server) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs recorded Brocade and Cisco MDS fabric captures.
- REQ-DISC-016 · NAS shares: SMB, NFS — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Samba, knfsd, rpc.mountd and NFS-Ganesha captured (T-303). Missing: Windows SMB (licence), NetApp ONTAP / PowerScale (appliances).
- REQ-DISC-017 · Object storage: S3, MinIO, Ceph RGW — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. MinIO and Ceph RGW captured (T-304). Missing: AWS S3 (account), Dell ECS, StorageGRID. Open: RGW public-access flag and MinIO anonymous policy need the bucket policy status read.
- REQ-DISC-018 · Load balancers: F5, Citrix ADC, A10, HAProxy, NGINX — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. HAProxy 3.2/2.8 and NGINX OSS stub_status captured (T-305, T-306). Missing: NGINX Plus API, F5 BIG-IP, Citrix ADC, A10 (commercial).
- REQ-DISC-019 · Network flow: NetFlow v5/v9, IPFIX, sFlow — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. NetFlow v5/v9, IPFIX and sFlow over IPv4 and IPv6 from softflowd and pmacct captured. Missing: hardware router/switch exporters.
- REQ-DISC-020 · Port scan / service fingerprint (nmap-class) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Linux services, xrdp, SQL Server, Oracle, etcd/kube-apiserver/kubelet, Exim, ProFTPD, Pure-FTPd, Samba, MongoDB, OpenLDAP, BIND, Docker, RabbitMQ, OpenSearch captured. Missing: WinRM, MS RPC, Exchange, FileZilla (Windows); VMware, Proxmox, Nutanix ports.
- REQ-DISC-021 · DNS zone discovery and sync (BIND, Windows DNS, Infoblox, Route 53) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. BIND, Knot and PowerDNS AXFR captured (T-309). Missing: Windows DNS (licence), Infoblox (appliance), Route 53 (account).
- REQ-DISC-022 · DHCP scope/lease discovery (ISC, Kea, Windows DHCP) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. ISC dhcpd and Kea with real leases captured (T-310). Missing: Windows DHCP (licence).
- REQ-DISC-023 · Active Directory / LDAP users, groups, service accounts — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. OpenLDAP and Samba AD DC captured (T-311). Missing: Microsoft Active Directory on a Windows DC.
- REQ-DISC-026 · PDU / UPS / CRAC monitoring over SNMP — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Code complete. Needs SNMP walks from real PDUs, UPS and CRAC units (APC, Raritan, Vertiv/Liebert); Net-SNMP implements none of their MIBs.
- REQ-DISC-027 · Vulnerability feed ingestion (NVD, vendor advisories, Tenable/Qualys/Rapid7 imports) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Three real NVD CVE API 2.0 responses parse (NVD score preferred, CISA KEV fields). Missing: Tenable, Qualys and Rapid7 import parsers need real exports from those products.
- REQ-CMDB-022 · SaaS asset inventory (Microsoft 365, Salesforce, ServiceNow, Workday, Google Workspace): seats, SSO, renewals, data flows — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. SaaS collector (Graph, Google Admin SDK, Salesforce, ServiceNow, Workday; T-075) plus the SaaS inventory read model and screen (ADR-041, d435514, T-213..T-215). Done needs recorded API responses from real tenants (R-004): Microsoft 365 developer tenant, Salesforce Developer Edition, ServiceNow PDI, Google Workspace and Workday sandboxes.
- REQ-CMDB-024 · Warranty tracking with vendor API lookups (Dell, HPE, Lenovo, Cisco, IBM) — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Vendor warranty and EoX lookups (Dell TechDirect, HPE, Lenovo, Cisco SN2INFO/EoX, IBM) need tenant API credentials and recorded responses before adapters can be written and tested without inventing response shapes (R-004). Integration vendors already registered (dell_techdirect, hpe_warranty, lenovo_warranty, cisco_sntc, ibm_support); lifecycle catalogue and asset endOfLife already consume their dates (ADR-039).
- REQ-INT-010 · ITSM: ServiceNow, Jira Service Management, Freshservice, Zendesk, BMC Remedy, Cherwell — Blocked 2026-12-02 on vendor access. ServiceNow and Jira Service Management incident creation exist (REQ-INT-005, bsm-engine integrations); the rest (Freshservice, Zendesk, BMC Helix/Remedy, Cherwell) and CMDB sync need vendor instances to record real responses (CLAUDE.md vendor lab; R-004: never fabricate fixtures; simulated data never closes a vendor row). Needed: a ServiceNow PDI, a Jira Service Management Cloud site, Freshservice and Zendesk trials, and BMC Helix / Ivanti (Cherwell) sandbox access.
- REQ-INT-014 · Warranty/EoX APIs: Dell, HPE, Lenovo, Cisco, IBM — Blocked 2026-11-10 on vendor access, like REQ-CMDB-024 (parked by Syed 2026-11-07): Done needs recorded responses from Dell, Lenovo and Cisco API accounts. HPE and IBM publish no open warranty API; adapters need their partner/support API access and documentation, which an implementation must not guess.
- REQ-INT-015 · Finance/procurement: SAP, Oracle, Coupa, QuickBooks — Blocked 2026-12-02 on vendor access: SAP (S/4HANA or Ariba sandbox), Oracle ERP Cloud, Coupa and QuickBooks Online developer sandboxes are needed to record real API responses (R-004). The vendor list in INTEGRATION_VENDORS has sap, coupa and oracle_erp; QuickBooks would be a tracker row and an enum addition.
- REQ-INT-017 · Backup/DR awareness: Veeam, Commvault, Rubrik — Built and tested against simulators and the compose stack; Blocked on access to a real Veeam, Commvault or Rubrik server (Syed, 2026-11-07).
- REQ-DISC-031 · Remote Collector install — PARKED 2026-11-07 (Syed): real vendor access, licences, tenants or the code-signing decision come later; meanwhile exercised in simulated mode (tools/simulator, ADR-042). Simulated runs never close this row. Bare-metal installers: systemd unit + install-node.sh, Windows service hosting + install-node.ps1, env file OPENMAP_NODE_ENV_FILE; node certs carry DNS SAN + serverAuth for the agent gateway

## Next up


## Open risks

- R-001 (High/Medium) docs/SPEC.md not yet provided; requirements seeded from CLAUDE.md, the capability map and the design canvas
- R-002 (High/High) Go toolchain not installed on the build machine
- R-003 (Medium/Medium) Memgraph community licence (BSL) constraints for commercial redistribution
- R-004 (High/High) Vendor fixtures require access to real devices for every collector family
- R-005 (Medium/High) 100k-node impact query budget of 1 s depends on Memgraph tuning and graph shape
- R-006 (Low/Medium) k6 is AGPL; must run as a separate process, never linked
