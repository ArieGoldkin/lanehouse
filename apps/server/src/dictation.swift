import AVFoundation
import Speech

@main struct Dictation {
    static func main() async {
        guard #available(macOS 26, *) else { exit(1) }
        do { try await run() } catch { exit(1) }
    }

    @available(macOS 26, *)
    static func run() async throws {
        let locale = Locale(identifier: "en-US")
        let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        guard SpeechTranscriber.isAvailable else { exit(1) }
        let mode = CommandLine.arguments.dropFirst().first
        if mode != "--prepared" {
            guard await SpeechTranscriber.installedLocales.contains(where: { $0.identifier(.bcp47) == "en-US" }) else { exit(1) }
            try await AssetInventory.reserve(locale: locale)
            let installed = await AssetInventory.status(forModules: [transcriber]) == .installed
            if mode == "--probe" || !installed { exit(installed ? 0 : 1) }
        }
        let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.prepareToAnalyze(in: format)
        let results = Task {
            var confirmed = ""
            for try await result in transcriber.results {
                let words = String(result.text.characters)
                let text = confirmed + words
                if result.isFinal { confirmed = text }
                try emit(["text": String(text.prefix(16000))])
            }
        }
        try emit(["ready": true])
        let audio = AsyncStream<AnalyzerInput>(unfolding: {
            let data = FileHandle.standardInput.readData(ofLength: 1280)
            if data.isEmpty { return nil }
            let count = AVAudioFrameCount(data.count / 2)
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count)!
            buffer.frameLength = count
            data.copyBytes(to: UnsafeMutableRawBufferPointer(start: buffer.int16ChannelData![0], count: data.count))
            return AnalyzerInput(buffer: buffer)
        })
        if let end = try await analyzer.analyzeSequence(audio) {
            try await analyzer.finalizeAndFinish(through: end)
        } else {
            await analyzer.cancelAndFinishNow()
            return try emit(["done": true])
        }
        try await results.value
        try emit(["done": true])
    }

    static func emit(_ frame: [String: Any]) throws {
        var data = try JSONSerialization.data(withJSONObject: frame)
        data.append(10)
        try FileHandle.standardOutput.write(contentsOf: data)
    }
}
