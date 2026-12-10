import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
}

// Signing material lives outside version control; see keystore.properties.
// Absent file simply means release builds come out unsigned instead of failing.
val keystoreProps = Properties().apply {
    val file = rootProject.file("keystore.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}
val releaseStoreFile = keystoreProps.getProperty("storeFile")

android {
    namespace = "com.sakura.encryptor"
    compileSdk = 35

    signingConfigs {
        if (releaseStoreFile != null) {
            create("release") {
                storeFile = rootProject.file(releaseStoreFile)
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    defaultConfig {
        applicationId = "com.sakura.encryptor"
        minSdk = 26
        targetSdk = 35
        versionCode = 3
        versionName = "1.0.2"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        vectorDrawables { useSupportLibrary = true }
    }

    /**
     * Two APKs from one tree: `plain` is the regular build, `openlist` bundles
     * the in-process OpenList server. The AAR is a 28 MB binary built by
     * openlist-lib/build.ps1 and is not committed, so it is wired only into the
     * `openlist` flavor and the build fails there when it is missing.
     */
    flavorDimensions += "openlist"
    productFlavors {
        create("plain") {
            dimension = "openlist"
        }
        create("openlist") {
            dimension = "openlist"
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            // R8 shrinks and optimises: smaller APK and a faster cold start.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            if (releaseStoreFile != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
        freeCompilerArgs += listOf(
            "-opt-in=androidx.compose.material3.ExperimentalMaterial3Api",
            "-opt-in=androidx.compose.foundation.ExperimentalFoundationApi",
        )
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    testOptions {
        unitTests {
            // android.util.Log is only a stub in local unit tests: every call
            // throws unless this is enabled. Any code path that logs on failure —
            // which is exactly where the interesting cases live — would otherwise
            // fail the test that exercises it.
            isReturnDefaultValues = true
        }
    }
}

ksp {
    arg("room.schemaLocation", "$projectDir/schemas")
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.documentfile)
    // Fingerprint / face unlock for the launch gate.
    implementation(libs.androidx.biometric)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.extended)
    debugImplementation(libs.androidx.compose.ui.tooling)

    implementation(libs.androidx.navigation.compose)

    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.ui)
    implementation(libs.androidx.media3.common)
    implementation(libs.androidx.media3.transformer)
    implementation(libs.androidx.media3.muxer)
    implementation(libs.androidx.media3.session)

    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)

    implementation(libs.androidx.room.runtime)
    implementation(libs.androidx.room.ktx)
    ksp(libs.androidx.room.compiler)

    implementation(libs.androidx.datastore.preferences)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.coil.compose)

    // In-process OpenList, bound from Go by openlist-lib/build.ps1. The AAR is
    // a 28 MB artifact and is not committed, so only the `openlist` flavor
    // carries it; `plain` keeps building without any Go toolchain.
    // The flavor-specific configuration name has no typed accessor in this
    // script, so it is addressed by name.
    add("openlistImplementation", files("libs/openlistlib.aar"))

    testImplementation(libs.junit)

    // The transcode path cannot be unit-tested: it needs real decoders,
    // encoders and an MP4 muxer, none of which exist on the JVM. These run it on
    // a device instead.
    androidTestImplementation(libs.junit)
    androidTestImplementation(libs.androidx.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
}

// A missing AAR would otherwise yield an "openlist" APK without the server, so
// the assemble/bundle tasks of that flavor refuse to run without it.
val openListAar = layout.projectDirectory.file("libs/openlistlib.aar")
val verifyOpenListLib = tasks.register("verifyOpenListLib") {
    val aar = openListAar.asFile
    doLast {
        if (!aar.exists()) {
            throw GradleException(
                "缺少 ${aar}，无法打包 openlist 版本。先运行 ske_android/openlist-lib/build.ps1。"
            )
        }
    }
}

tasks.configureEach {
    if (name.startsWith("assembleOpenlist") || name.startsWith("bundleOpenlist")) {
        dependsOn(verifyOpenListLib)
    }
}

// The embedded OpenList is a compiled Go artifact, so "use the newest version"
// means rebuilding the AAR before the flavor compiles. On Windows a PowerShell
// is always available; other platforms keep the explicit-step workflow (CI runs
// openlist-lib/build.ps1 before Gradle). The script resolves upstream's latest
// release and skips when the tag and wrapper are unchanged, so a normal build
// pays for one release-lookup request, not for a rebuild.
val openListScript = rootProject.layout.projectDirectory.file("openlist-lib/build.ps1")
val autoUpdateOpenList = providers.gradleProperty("openlist.autoUpdate")
    .map { it.toBoolean() }
    .orElse(true)
    .get()
val isWindows = System.getProperty("os.name").lowercase().contains("win")

if (isWindows && autoUpdateOpenList && openListScript.asFile.exists()) {
    // Prefer the absolute path: a Gradle daemon does not always inherit PATH
    // entries added by the shell that launched it.
    val powershell = System.getenv("SystemRoot")
        ?.let { "$it\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" }
        ?.takeIf { rootProject.file(it).exists() }
        ?: "powershell"

    val refreshOpenList = tasks.register<Exec>("refreshOpenList") {
        group = "build"
        description = "Resolve the latest OpenList release and rebuild libs/openlistlib.aar"
        workingDir = rootProject.projectDir
        commandLine(
            powershell, "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-File", openListScript.asFile.absolutePath,
            "-Tag", "latest",
        )
        isIgnoreExitValue = true
        var aarStampBefore = -1L
        doFirst {
            val aar = openListAar.asFile
            aarStampBefore = if (aar.exists()) aar.lastModified() * 1000 + aar.length() else -1L
        }
        doLast {
            val aar = openListAar.asFile
            val exit = executionResult.get().exitValue
            val stampAfter = if (aar.exists()) aar.lastModified() * 1000 + aar.length() else -1L
            if (exit != 0) {
                if (!aar.exists()) {
                    throw GradleException(
                        "自动更新内置 OpenList 失败（exit $exit），且 ${aar} 不存在。" +
                            "请联网后重试，或手动运行 openlist-lib/build.ps1 -Tag vX.Y.Z。"
                    )
                }
                logger.warn("自动更新内置 OpenList 失败（exit $exit），继续使用现有 ${aar.name}。")
            } else if (stampAfter != aarStampBefore) {
                // A changed AAR means new native inputs. Remove the previous
                // APK: the packaging step can otherwise append the new entries
                // onto the old file, and the APK grows by the old .so size.
                project.delete(
                    fileTree(layout.buildDirectory.dir("outputs/apk/openlist")) {
                        include("**/*.apk")
                    }
                )
            }
        }
    }

    // `pre…Build` runs before the flavor's compile tasks, i.e. before the AAR
    // is read from the dependency configuration. `-Popenlist.autoUpdate=false`
    // restores the old "the AAR must already be there" behaviour.
    tasks.configureEach {
        if (name.startsWith("preOpenlist") && name.endsWith("Build")) {
            dependsOn(refreshOpenList)
        }
    }
}
