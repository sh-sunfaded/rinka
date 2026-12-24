{
  description = "rinka (燐火): Firefox⇄Vibe MCP橋。extension + native host を1 derivationに。";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        nodejs = pkgs.nodejs_22;
      in
      {
        packages.rinka = pkgs.stdenv.mkDerivation {
          pname = "rinka";
          version = "0.5.0";
          src = ./.;
          nativeBuildInputs = [ nodejs pkgs.curl ];
          dontBuild = false;
          buildPhase = ''
            runHook preBuild
            export HOME="$TMPDIR"
            unset RINKA_NIX_BUILD
            unset RINKA_NODE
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
            cp -r native-host "$out/share/rinka/native-host"
            chmod +x "$out/share/rinka/native-host/install/rinka-host.sh"

            # wrapperはRINKA_NODEへ絶対pathのNodeを埋め、PATHのnodeに依存しない
            cp native-host/install/rinka-host-nix.sh.in "$out/bin/rinka-host"
            substituteInPlace "$out/bin/rinka-host" \
              --subst-var-by bash "${pkgs.bash}" \
              --subst-var-by node "${nodejs}" \
              --subst-var-by out "$out"
            chmod +x "$out/bin/rinka-host"

            sed "s|/replace/me/.local/bin/rinka-host|$out/bin/rinka-host|" \
              "$out/share/rinka/native-host/install/rinka.json" \
              > "$out/lib/mozilla/native-messaging-hosts/rinka.json"
            test -x "$out/bin/rinka-host"
            test -f "$out/share/rinka/extension/manifest.json"
            test -f "$out/share/rinka/native-host/src/index.ts"
            test -f "$out/lib/mozilla/native-messaging-hosts/rinka.json"
            grep -F "\"path\": \"$out/bin/rinka-host\"" "$out/lib/mozilla/native-messaging-hosts/rinka.json"
            runHook postInstall
          '';
        };

        packages.default = self.packages.${system}.rinka;
        defaultPackage = self.packages.${system}.rinka;
        devShells.default = pkgs.mkShell {
          packages = [ nodejs pkgs.curl pkgs.jq pkgs.openssl ];
        };
      });
}
