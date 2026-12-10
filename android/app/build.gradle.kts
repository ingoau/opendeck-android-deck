plugins {
    id("com.android.application")
}

android {
    namespace = "io.github.ingoau.androiddeck"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.ingoau.androiddeck"
        minSdk = 21
        targetSdk = 35
        versionCode = 3
        versionName = "0.2.0"
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Signed with the debug key so the release APK can be sideloaded as-is.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }

    lint {
        // targetSdk 35 is fine for sideloading; don't fail release builds on Play Store checks.
        abortOnError = false
        checkReleaseBuilds = false
    }
}
