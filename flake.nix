{
  description = "User-space development shell for agent-workspace-kit (no nix-darwin, sudo, root pf, or Tailscale required)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/478c8314389ef60a6286b825d8ab363ab62f73bd";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = f:
        builtins.listToAttrs (map (system: {
          name = system;
          value = f system;
        }) systems);
    in
    {
      devShells = forAllSystems (system:
        let
          # Nixpkgs 26.11 deprecated the x86_64-darwin stdenv; allow flake metadata
          # inspection across all four systems while Apple Silicon & Linux evaluate directly.
          # Intel macOS users can override inputs.nixpkgs to nixpkgs-26.05-darwin.
          pkgs = import nixpkgs {
            inherit system;
            config =
              if system == "x86_64-darwin"
              then {
                allowDeprecatedx86_64Darwin = "force";
                allowUnsupportedSystem = true;
              }
              else { };
          };
        in
        {
          default = pkgs.mkShell {
            name = "agent-workspace-kit";
            packages = [
              pkgs.nodejs_24
              pkgs.pnpm
              pkgs.rustc
              pkgs.cargo
              pkgs.clippy
              pkgs.rustfmt
              pkgs.git
              pkgs.jq
              pkgs.gh
              pkgs.curl
            ];
            shellHook = ''
              echo "agent-workspace-kit devShell (Node $(node -v), pnpm $(pnpm -v), Rust $(rustc --version | cut -d' ' -f2))"
            '';
          };
        });
    };
}
