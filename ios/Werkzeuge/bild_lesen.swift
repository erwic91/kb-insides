// Liest den Text aus einem Bildschirmfoto, je Zeile: Abstand von oben in Prozent, Text.
//   swiftc -o bild_lesen bild_lesen.swift && ./bild_lesen foto.png
import Foundation
import Vision

let anfrage = VNRecognizeTextRequest()
anfrage.recognitionLanguages = ["de-DE"]
let bild = URL(fileURLWithPath: CommandLine.arguments[1])
try VNImageRequestHandler(url: bild).perform([anfrage])
for zeile in anfrage.results ?? [] {
    guard let text = zeile.topCandidates(1).first?.string else { continue }
    print(Int((1 - zeile.boundingBox.maxY) * 100), text)
}
