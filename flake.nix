{
  description = "scrypted-bambu dev shell";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs?ref=nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = {
    nixpkgs,
    flake-utils,
    ...
  }:
    flake-utils.lib.eachDefaultSystem (system: let
      pkgs = import nixpkgs {inherit system;};
      # shared with ci through pnpm/setup
      nodeMajor = pkgs.lib.fileContents ./.node-version;
    in {
      devShells.default = pkgs.mkShell {
        packages = with pkgs; [
          pkgs."nodejs_${nodeMajor}"
          pnpm
          ffmpeg
        ];
        # package.json cannot say "type": "module", tsc then rejects the sdk's default import.
        # node warns on every src file it reparses as esm without this
        NODE_OPTIONS = "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON";
      };
    });
}
