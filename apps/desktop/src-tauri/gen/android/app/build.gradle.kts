import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

val signingProfilePath = providers.environmentVariable("TRAWL_ANDROID_SIGNING_PROPERTIES").orNull
val signingProfile = signingProfilePath?.let { rootProject.file(it) }
    ?: rootProject.file("keystore.properties")
check(signingProfilePath == null || signingProfilePath.isNotBlank() && signingProfile.isFile) {
    "TRAWL_ANDROID_SIGNING_PROPERTIES must reference an existing signing profile"
}
val releaseSigning = Properties().apply {
    if (signingProfile.isFile) signingProfile.reader(Charsets.UTF_8).use { load(it) }
}
fun signingProperty(name: String): String = releaseSigning.getProperty(name)?.takeIf { it.isNotBlank() }
    ?: error("Signing profile requires $name")

android {
    sourceSets.getByName("main").assets.srcDir(file("../../../../../../packages/config/locales"))
    compileSdk = 36
    namespace = "com.trawltools.trawl"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        // Keep the namespace for Tauri's generated Kotlin and JNI bindings.
        applicationId = "com.trawltools.trawl"
        minSdk = 24
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    if (signingProfile.isFile) {
        signingConfigs.create("release") {
            storeFile = rootProject.file(signingProperty("storeFile")).also {
                check(it.isFile) { "Signing keystore does not exist" }
            }
            storeType = releaseSigning.getProperty("storeType", "PKCS12")
            keyAlias = signingProperty("keyAlias")
            storePassword = releaseSigning.getProperty("passwordFile")?.let {
                rootProject.file(it).readText(Charsets.UTF_8).trimEnd('\r', '\n')
            } ?: signingProperty("password")
            check(!storePassword.isNullOrEmpty()) { "Signing password must not be empty" }
            keyPassword = storePassword
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = signingConfigs.findByName("release")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    // Invoke's constructor exposes Tauri's existing JSON mapper type.
    implementation(platform("com.fasterxml.jackson:jackson-bom:2.23.0"))
    implementation("com.fasterxml.jackson.core:jackson-databind")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("com.google.android.material:material:1.14.0")
    implementation("androidx.lifecycle:lifecycle-process:2.11.1")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.7.0")
}

apply(from = file("tauri.build.gradle.kts"))
