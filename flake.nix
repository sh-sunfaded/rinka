{
  description = "rinka (燐火): Firefox⇄Vibe MCP橋。extension + Go製native host を1 derivationに。";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        nodejs = pkgs.nodejs_22;
        go = pkgs.go;
      in
      {
        packages.rinka = pkgs.stdenv.mkDerivation {
          pname = "rinka";
          version = "0.5.0";
          src = ./.;
          # hostはGo標準libraryだけのCGO無し単一binary。Nodeは検査（extension・配布）だけに使う。
          nativeBuildInputs = [ go nodejs ];
          dontBuild = false;
          buildPhase = ''
            runHook preBuild
            export HOME="$TMPDIR"
            export GOCACHE="$TMPDIR/go-cache"
            export GOTOOLCHAIN=local
            export CGO_ENABLED=0
            unset RINKA_NIX_BUILD
            (cd native-host && ${go}/bin/go test ./...)
            (cd native-host && ${go}/bin/go build -trimpath -buildvcs=false -o "$TMPDIR/rinka-host" ./cmd/rinka-host)
            ${nodejs}/bin/node --experimental-strip-types --no-warnings test/run-tests.ts
            ${nodejs}/bin/node --experimental-strip-types --no-warnings test/feature-tests.ts
            ${nodejs}/bin/node --experimental-strip-types --no-warnings test/distribution-tests.ts
            bash tools/ts-style-check.sh
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            mkdir -p "$out/share/rinka" "$out/bin" "$out/lib/mozilla/native-messaging-hosts"
            cp -r extension "$out/share/rinka/extension"
            install -m 0755 "$TMPDIR/rinka-host" "$out/bin/rinka-host"

            sed "s|/replace/me/.local/bin/rinka-host|$out/bin/rinka-host|" \
              native-host/install/rinka.json \
              > "$out/lib/mozilla/native-messaging-hosts/rinka.json"
            test -x "$out/bin/rinka-host"
            test -f "$out/share/rinka/extension/manifest.json"
            test -f "$out/lib/mozilla/native-messaging-hosts/rinka.json"
            grep -F "\"path\": \"$out/bin/rinka-host\"" "$out/lib/mozilla/native-messaging-hosts/rinka.json"
            runHook postInstall
          '';
        };

        packages.default = self.packages.${system}.rinka;
        defaultPackage = self.packages.${system}.rinka;
        devShells.default = pkgs.mkShell {
          packages = [ go nodejs pkgs.curl pkgs.jq ];
        };
      });
}
