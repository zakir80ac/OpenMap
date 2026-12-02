// REQ-INT-013 (ADR-081) — terraform-provider-openmap: the OpenMap provider for OpenTofu and Terraform, served over the
// plugin protocol (version 6). `-debug` starts it for a debugger, printing the reattach configuration.
package main

import (
	"context"
	"flag"
	"log"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"

	"github.com/openmap/openmap/apps/terraform-provider/internal/provider"
)

// version is set at build time (-ldflags "-X main.version=..."); a local build reports "dev".
var version = "dev"

// Address is the provider's source address in the OpenTofu and Terraform registries.
const Address = "registry.opentofu.org/openmap/openmap"

func main() {
	debug := flag.Bool("debug", false, "start the provider for a debugger")
	flag.Parse()
	err := providerserver.Serve(context.Background(), provider.New(version), providerserver.ServeOpts{Address: Address, Debug: *debug})
	if err != nil {
		log.Fatal(err)
	}
}
