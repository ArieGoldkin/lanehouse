import Foundation
#if canImport(Speech)
import Speech
#endif

@main struct DictationModel {
    static func main() async {
        #if canImport(Speech)
        if #available(macOS 26, *), SpeechTranscriber.isAvailable {
            let installed = await SpeechTranscriber.installedLocales
            exit(installed.contains { $0.identifier(.bcp47) == "en-US" } ? 0 : 77)
        }
        #endif
        exit(77)
    }
}
