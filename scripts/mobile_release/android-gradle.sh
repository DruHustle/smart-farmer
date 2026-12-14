#!/usr/bin/env bash
set -euo pipefail

gradle=${1:?Provide the Gradle executable}
shift
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/farmer-gradle.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
repository="$work/repository"

# The React Native included build requires settings and formatting plugins even
# with a preinstalled JDK. Seed only the locked artifacts before invoking Gradle
# so a cold build does not depend on the Plugin Portal's first response.
download() {
  local artifact=$1 expected=$2 actual target
  target="$repository/$artifact"
  mkdir -p -- "$(dirname "$target")"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 10 --max-time 45 --retry 2 --retry-max-time 60 \
    --output "$target" "https://plugins.gradle.org/m2/$artifact"
  actual=$(shasum -a 256 "$target")
  if [[ ${actual%% *} != "$expected" ]]; then
    printf 'Gradle plugin checksum mismatch for %s\n' "${artifact##*/}" >&2
    return 1
  fi
}

marker=org.gradle.toolchains.foojay-resolver-convention.gradle.plugin
module=org/gradle/toolchains/foojay-resolver/1.0.0/foojay-resolver-1.0.0
download "org/gradle/toolchains/foojay-resolver-convention/$marker/1.0.0/$marker-1.0.0.pom" \
  f133249a18754ae6a1d2701d00d849b1afba7b0683ddb5fc1b18a70071cec2fa
download "$module.pom" 9bc48b49e422d9edabc396ac18d8b041dfc22212d7fae8e35667d285d481029a
download "$module.module" 6190cf0e42e664c11e1ac0a785699ab02b549cea34392c679f36d8a2c550fcb9
download "$module.jar" 78b86a47dfdf7697c9bd15da78983fd80da7247d6e02fc106bdf07e0388b60a8

ktfmt_marker=com.ncorti.ktfmt.gradle.gradle.plugin
ktfmt_module=com/ncorti/ktfmt/gradle/plugin/0.22.0/plugin-0.22.0
download "com/ncorti/ktfmt/gradle/$ktfmt_marker/0.22.0/$ktfmt_marker-0.22.0.pom" \
  b92fbf8c899b8e401da76ef9c3a37417404f3818819c180e25ccd6a4e13d6d36
download "$ktfmt_module.pom" f52a772ff45b6aec4d0149267239baf1ac170d256b97d31a646ce9e0c4a394ba
download "$ktfmt_module.module" 8481dd3407fe26ca4aff310b43b45bcbaa7b1e55bb597bf5c33419ee9c3b30c3
download "$ktfmt_module.jar" 547cbe949294cd15da68f860a13999abb78a9e9f15a3a3fca0a98b6a06c88279

cat > "$work/foojay.gradle" <<'GRADLE'
gradle.beforeSettings { settings ->
    // Leave the implicit plugin repositories of the app and other included builds intact.
    if (!settings.settingsDir.toPath().endsWith('node_modules/@react-native/gradle-plugin')) {
        return
    }
    settings.pluginManagement.repositories.maven {
        name = 'FarmerPinnedPlugins'
        url = new File(System.getenv('FARMER_GRADLE_PLUGIN_REPOSITORY')).toURI()
        content {
            includeVersion('org.gradle.toolchains.foojay-resolver-convention',
                'org.gradle.toolchains.foojay-resolver-convention.gradle.plugin', '1.0.0')
            includeVersion('org.gradle.toolchains', 'foojay-resolver', '1.0.0')
            includeVersion('com.ncorti.ktfmt.gradle',
                'com.ncorti.ktfmt.gradle.gradle.plugin', '0.22.0')
            includeVersion('com.ncorti.ktfmt.gradle', 'plugin', '0.22.0')
        }
    }
    // Limit the alternate Central endpoint to the React Native build's
    // missing plugin marker and classpath dependencies. Keep normal fallback.
    settings.pluginManagement.repositories.maven {
        name = 'FarmerCentralMirror'
        url = 'https://maven-central.storage-download.googleapis.com/maven2/'
        content {
            includeVersion('org.jetbrains.kotlin.jvm', 'org.jetbrains.kotlin.jvm.gradle.plugin', '2.2.0')
            includeVersion('org.jetbrains.kotlin', 'kotlin-gradle-plugin', '2.2.0')
            includeVersion('org.jetbrains.kotlin', 'kotlin-gradle-plugins-bom', '2.2.0')
            includeVersion('org.jetbrains.kotlin', 'kotlin-stdlib', '2.1.10')
            includeVersion('org.jetbrains.kotlin', 'kotlin-stdlib', '2.3.0')
            includeVersion('io.github.java-diff-utils', 'java-diff-utils', '4.15')
        }
    }
}
GRADLE

FARMER_GRADLE_PLUGIN_REPOSITORY="$repository" bash "$gradle" --init-script "$work/foojay.gradle" "$@"
