import java.nio.file.Files;
import java.nio.file.Path;
import xcuitest.installer.BuildProducts;
import xcuitest.installer.Context;
import xcuitest.installer.IOSBuildProductsExtractor;
import util.IOSDeviceType;

public final class VerifyDriverExtraction {
    public static void main(String[] args) throws Exception {
        if (args.length != 1) throw new IllegalArgumentException("one isolated extraction path required");
        Path target = Path.of(args[0]).toAbsolutePath();
        if (Files.exists(target)) throw new IllegalArgumentException("target must not already exist");
        Files.createDirectories(target);
        BuildProducts products = new IOSBuildProductsExtractor(
            target, Context.CLI, IOSDeviceType.SIMULATOR
        ).extract("driver-iPhoneSimulator");
        Path expectedConfig = target.resolve("maestro-driver-ios-config.xctestrun");
        Path expectedRunner = target.resolve("Debug-iphonesimulator/maestro-driver-iosUITests-Runner.app");
        Path expectedHost = target.resolve("Debug-iphonesimulator/maestro-driver-ios.app");
        if (!products.getXctestRunPath().toPath().equals(expectedConfig)) throw new AssertionError("wrong config location");
        if (!products.getUiRunnerPath().toPath().equals(expectedRunner)) throw new AssertionError("wrong runner location");
        if (!Files.isRegularFile(expectedConfig) || !Files.isDirectory(expectedRunner) || !Files.isDirectory(expectedHost)) {
            throw new AssertionError("required build products missing");
        }
        if (Files.exists(target.resolve("Debug-iphonesimulator/maestro-driver-iosUITests-Runner.zip"))) {
            throw new AssertionError("extractor did not remove consumed runner archive");
        }
        System.out.println("Simulator resource extraction: passed");
    }
}
