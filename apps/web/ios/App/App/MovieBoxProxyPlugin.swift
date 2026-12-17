import Foundation
import Capacitor
import Network

/**
 * PINGO TV — the MovieBox proxy, inside the iOS app.
 *
 * The CDN behind MovieBox blocks datacenter ranges (Render/AWS answers 426,
 * Cloudflare 429) but allows a phone's own connection. So the proxy runs here:
 * the WebView asks `http://127.0.0.1:<port>`, this plugin fetches MovieBox from
 * the phone's IP, and the film never touches Supabase.
 *
 * Same flow as `supabase/functions/tv-hindi`:
 *
 *   1. `tmdb_id` and `type` arrive from the page.
 *   2. TMDB is asked for the title, through Supabase's `tmdb` function so no
 *      token is needed here.
 *   3. MovieBox is searched, the best Hindi match is picked, and
 *      `/subject/play` is asked whether that exact episode has a stream.
 *   4. The stream is handed back as a URL on this server's own `/stream`,
 *      which fetches it with the Referer the CDN demands and copies the bytes
 *      straight to the socket — no buffering.
 *
 * Bound to 127.0.0.1 only: nothing on the network can reach it.
 */
@objc(MovieBoxProxyPlugin)
public class MovieBoxProxyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MovieBoxProxyPlugin"
    public let jsName = "MovieBoxProxy"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    ]

    private static let userAgent =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36"
    private static let clientInfo = "{\"timezone\":\"Asia/Calcutta\"}"
    private static let movieBoxAPI = "https://h5-api.aoneroom.com/wefeed-h5api-bff"
    private static let movieBoxHost = "moviebox.ph"
    private static let supabaseURL = "https://acuaktbumqtvriqadfcu.supabase.co"
    private static let supabaseAnonKey =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFjdWFrdGJ1bXF0dnJpcWFkZmN1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTczNzAwMTYsImV4cCI6MjExMjk0NjAxNn0.K1rVgkunkS9hHEzHXV_qlMm9OdiBKG373DQwxJeSgm8"

    private var listener: NWListener?
    private var port: UInt16 = 0
    private let queue = DispatchQueue(label: "chat.pingo.moviebox")

    @objc func start(_ call: CAPPluginCall) {
        if listener != nil {
            call.resolve(["port": Int(port)])
            return
        }
        do {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
            let listener = try NWListener(using: parameters)
            listener.newConnectionHandler = { [weak self] connection in
                self?.handle(connection)
            }
            listener.stateUpdateHandler = { [weak self] state in
                guard let self else { return }
                if case .ready = state, let value = listener.port?.rawValue {
                    self.port = value
                    call.resolve(["port": Int(value)])
                    // Warm it: the guest token is fetched now, so the first film does not wait for it.
                    self.queue.async { _ = self.guestToken() }
                }
            }
            listener.start(queue: queue)
            self.listener = listener
        } catch {
            call.reject("MovieBox proxy did not start: \(error.localizedDescription)")
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        listener?.cancel()
        listener = nil
        port = 0
        call.resolve()
    }

    // MARK: - HTTP server

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        readRequest(connection, buffer: Data())
    }

    private func readRequest(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var accumulated = buffer
            if let data { accumulated.append(data) }

            if let range = accumulated.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: accumulated[..<range.lowerBound], as: UTF8.self)
                self.route(head, connection: connection)
                return
            }
            if isComplete || error != nil {
                connection.cancel()
                return
            }
            self.readRequest(connection, buffer: accumulated)
        }
    }

    private func route(_ head: String, connection: NWConnection) {
        let lines = head.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else {
            connection.cancel()
            return
        }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else {
            connection.cancel()
            return
        }
        let method = String(parts[0])
        let target = String(parts[1])

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[name] = value
        }

        if method == "OPTIONS" {
            respond(connection, status: 204, headers: [:], body: Data())
            return
        }
        guard method == "GET" else {
            respondJSON(connection, status: 405, body: "{\"error\":\"Method not allowed\"}")
            return
        }

        let split = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let path = String(split.first ?? "")
        let query = split.count > 1 ? parseQuery(String(split[1])) : [:]

        if path == "/health" {
            respondJSON(connection, status: 200, body: "{\"ok\":true}")
            return
        }
        if path == "/stream" {
            proxy(connection, target: query["u"], referer: query["r"], range: headers["range"], userAgent: query["ua"], allowAnyHost: false)
            return
        }
        if path == "/live" {
            // A live channel (iptv-org): any host, with its own referrer and user-agent.
            proxy(connection, target: query["u"], referer: query["r"], range: headers["range"], userAgent: query["ua"], allowAnyHost: true)
            return
        }
        resolve(connection, query: query)
    }

    private func parseQuery(_ raw: String) -> [String: String] {
        var out: [String: String] = [:]
        for pair in raw.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2 else { continue }
            let key = String(parts[0]).removingPercentEncoding ?? String(parts[0])
            let value = String(parts[1]).removingPercentEncoding ?? String(parts[1])
            out[key] = value
        }
        return out
    }

    private func respondJSON(_ connection: NWConnection, status: Int, body: String) {
        respond(connection, status: status, headers: ["Content-Type": "application/json"], body: Data(body.utf8))
    }

    private func respond(_ connection: NWConnection, status: Int, headers: [String: String], body: Data) {
        var head = "HTTP/1.1 \(status) \(reason(status))\r\n"
        head += "Access-Control-Allow-Origin: *\r\n"
        head += "Access-Control-Allow-Headers: *\r\n"
        head += "Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n"
        for (name, value) in headers { head += "\(name): \(value)\r\n" }
        head += "Content-Length: \(body.count)\r\n"
        head += "Connection: close\r\n\r\n"

        var payload = Data(head.utf8)
        payload.append(body)
        connection.send(content: payload, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private func reason(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 204: return "No Content"
        case 206: return "Partial Content"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 502: return "Bad Gateway"
        default: return "OK"
        }
    }

    // MARK: - The stream, copied straight through

    private func proxy(_ connection: NWConnection, target: String?, referer: String?, range: String?, userAgent: String?, allowAnyHost: Bool) {
        guard let target,
              let url = URL(string: target),
              allowAnyHost || target.range(of: #"^https://[a-z0-9.-]+\.(hakunaymatata\.com|aoneroom\.com|moviebox\.ph|mzfi\.me)/"#, options: .regularExpression) != nil
        else {
            respondJSON(connection, status: 403, body: "{\"error\":\"host not allowed\"}")
            return
        }

        var request = URLRequest(url: url)
        request.setValue(userAgent?.isEmpty == false ? userAgent! : Self.userAgent, forHTTPHeaderField: "User-Agent")
        if let referer, !referer.isEmpty { request.setValue(referer, forHTTPHeaderField: "Referer") }
        if let range, !range.isEmpty { request.setValue(range, forHTTPHeaderField: "Range") }
        request.timeoutInterval = 30

        let session = URLSession(configuration: .default, delegate: StreamDelegate(connection: connection), delegateQueue: nil)
        let task = session.dataTask(with: request)
        task.resume()
    }

    // MARK: - Resolve: TMDB -> MovieBox -> a stream URL

    private func resolve(_ connection: NWConnection, query: [String: String]) {
        guard let tmdbId = query["tmdb_id"], tmdbId.range(of: #"^\d+$"#, options: .regularExpression) != nil else {
            respondJSON(connection, status: 400, body: "{\"error\":\"tmdb_id is required\"}")
            return
        }
        let type = query["type"] == "tv" ? "tv" : "movie"
        let season = max(1, Int(query["season"] ?? "1") ?? 1)
        let episode = max(1, Int(query["episode"] ?? "1") ?? 1)
        // The viewer's language: "hi", "en" or "any". Older apps send nothing, and wanted Hindi.
        var lang = query["lang"] ?? "hi"
        if lang.range(of: #"^([a-z]{2}|any)$"#, options: .regularExpression) == nil { lang = "hi" }

        guard let details = tmdbDetails(type: type, id: tmdbId) else {
            respondJSON(connection, status: 404, body: "{\"error\":\"title not found\"}")
            return
        }
        let title = (details["title"] as? String)
            ?? (details["name"] as? String)
            ?? (details["original_title"] as? String)
            ?? (details["original_name"] as? String)
            ?? ""
        guard !title.isEmpty else {
            respondJSON(connection, status: 404, body: "{\"error\":\"title not found\"}")
            return
        }

        guard let bearer = guestToken() else {
            respondJSON(connection, status: 502, body: "{\"error\":\"MovieBox is not answering\"}")
            return
        }

        let year = yearOf((details["release_date"] as? String) ?? (details["first_air_date"] as? String))
        let wantedType = type == "tv" ? 2 : 1
        let original = details["original_language"] as? String ?? ""

        var ranked: [(item: [String: Any], score: Int)] = []
        for item in search(title, bearer: bearer) {
            guard (item["subjectType"] as? Int) == wantedType,
                  let subjectId = item["subjectId"] as? String,
                  let detailPath = item["detailPath"] as? String
            else { continue }
            // MovieBox keeps every dub as its own title ("Leo [Tamil]"): only the asked-for one counts.
            let dub = Self.dubOf(item["title"] as? String ?? "", original: original)
            if lang != "any" && dub != lang { continue }
            let value = score(item, title: title, type: type, season: season, year: year, lang: lang)
            if value < 50 { continue }
            ranked.append((item, value))
        }
        ranked.sort { $0.score > $1.score }

        let se = type == "tv" ? season : 0
        let ep = type == "tv" ? episode : 0

        for entry in ranked.prefix(4) {
            guard let subjectId = entry.item["subjectId"] as? String,
                  let detailPath = entry.item["detailPath"] as? String,
                  let check = playCheck(subjectId: subjectId, detailPath: detailPath, se: se, ep: ep, bearer: bearer),
                  let streams = check["streams"] as? [[String: Any]],
                  !streams.isEmpty
            else { continue }

            let referer = check["referer"] as? String ?? ""
            let subject = (entry.item["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let dub = Self.dubOf(subject, original: original) ?? lang
            let name = Self.languageName(dub)

            /*
             * Every quality the API offered, best first — not only the best
             * one. The player's quality menu is built from these.
             */
            var sources: [[String: Any]] = []
            for stream in streams {
                guard let streamURL = stream["url"] as? String, !streamURL.isEmpty else { continue }
                let proxy = "http://127.0.0.1:\(port)/stream?u=\(encode(streamURL))&r=\(encode(referer))"
                var source: [String: Any] = [
                    "name": name == "Hindi" ? "Hindi Dub" : name,
                    "language": dub,
                    "url": proxy,
                    "type": "hls",
                    "format": "mp4",
                    "subject": subject,
                ]
                if let resolution = stream["resolutions"] as? String, !resolution.isEmpty {
                    source["quality"] = "\(resolution)p"
                }
                if let duration = stream["duration"] as? Int, duration > 0 {
                    source["duration"] = duration
                }
                sources.append(source)
            }
            if sources.isEmpty { continue }

            let body = try? JSONSerialization.data(withJSONObject: ["sources": sources])
            respond(connection, status: 200, headers: ["Content-Type": "application/json"], body: body ?? Data())
            return
        }

        let embed = type == "tv"
            ? "https://embedmaster.link/tv/\(tmdbId)/\(season)/\(episode)"
            : "https://embedmaster.link/movie/\(tmdbId)"
        let body = try? JSONSerialization.data(withJSONObject: ["sources": [["name": "EmbedMaster", "url": embed, "type": "embed"]]])
        respond(connection, status: 200, headers: ["Content-Type": "application/json"], body: body ?? Data())
    }

    private func tmdbDetails(type: String, id: String) -> [String: Any]? {
        guard let url = URL(string: "\(Self.supabaseURL)/functions/v1/tmdb?endpoint=/\(type)/\(id)&append_to_response=external_ids&language=en-US") else { return nil }
        var request = URLRequest(url: url)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(Self.supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(Self.supabaseAnonKey)", forHTTPHeaderField: "Authorization")
        return syncJSON(request)
    }

    /** MovieBox's guest token, kept for a while: asking for it on every film added a round trip to each. */
    private var keptToken: String?
    private var keptTokenAt = Date.distantPast

    private func guestToken() -> String? {
        if let kept = keptToken, Date().timeIntervalSince(keptTokenAt) < 20 * 60 { return kept }
        let fresh = fetchGuestToken()
        if let fresh {
            keptToken = fresh
            keptTokenAt = Date()
        }
        return fresh
    }

    private func fetchGuestToken() -> String? {
        guard let url = URL(string: "\(Self.movieBoxAPI)/home?host=\(Self.movieBoxHost)") else { return nil }
        var request = URLRequest(url: url)
        request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("https://\(Self.movieBoxHost)/", forHTTPHeaderField: "Referer")
        request.setValue("https://\(Self.movieBoxHost)", forHTTPHeaderField: "Origin")
        request.setValue(Self.clientInfo, forHTTPHeaderField: "x-client-info")
        request.setValue("en", forHTTPHeaderField: "x-request-lang")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let semaphore = DispatchSemaphore(value: 0)
        var token: String?
        URLSession.shared.dataTask(with: request) { _, response, _ in
            if let http = response as? HTTPURLResponse,
               let raw = http.value(forHTTPHeaderField: "x-user"),
               let data = raw.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                token = json["token"] as? String
            }
            semaphore.signal()
        }.resume()
        _ = semaphore.wait(timeout: .now() + 12)
        return token
    }

    private func search(_ keyword: String, bearer: String) -> [[String: Any]] {
        guard let url = URL(string: "\(Self.movieBoxAPI)/subject/search?host=\(Self.movieBoxHost)") else { return [] }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("https://\(Self.movieBoxHost)/", forHTTPHeaderField: "Referer")
        request.setValue("https://\(Self.movieBoxHost)", forHTTPHeaderField: "Origin")
        request.setValue(Self.clientInfo, forHTTPHeaderField: "x-client-info")
        request.setValue("en", forHTTPHeaderField: "x-request-lang")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "keyword": keyword, "page": 1, "perPage": 20, "subjectType": 0,
        ])

        guard let json = syncJSON(request),
              let data = json["data"] as? [String: Any],
              let items = data["items"] as? [[String: Any]]
        else { return [] }
        return items
    }

    private func playCheck(subjectId: String, detailPath: String, se: Int, ep: Int, bearer: String) -> [String: Any]? {
        var domain = "https://mzfi.me"
        if let url = URL(string: "\(Self.movieBoxAPI)/media-player/get-domain?host=\(Self.movieBoxHost)") {
            var request = URLRequest(url: url)
            request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
            request.setValue("https://\(Self.movieBoxHost)/", forHTTPHeaderField: "Referer")
            request.setValue("https://\(Self.movieBoxHost)", forHTTPHeaderField: "Origin")
            request.setValue(Self.clientInfo, forHTTPHeaderField: "x-client-info")
            request.setValue("en", forHTTPHeaderField: "x-request-lang")
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
            if let json = syncJSON(request), let value = json["data"] as? String, !value.isEmpty {
                domain = value
            }
        }

        let referer = domain.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
            + "/spa/videoPlayPage/movies/\(detailPath)?id=\(subjectId)&type=/movie/detail&detailSe=\(se)&detailEp=\(ep)&lang=en"

        guard let url = URL(string: "\(Self.movieBoxAPI)/subject/play?subjectId=\(subjectId)&se=\(se)&ep=\(ep)&detailPath=\(detailPath)&host=\(Self.movieBoxHost)") else { return nil }
        var request = URLRequest(url: url)
        request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(Self.clientInfo, forHTTPHeaderField: "x-client-info")
        request.setValue(referer, forHTTPHeaderField: "Referer")
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")

        guard let json = syncJSON(request),
              let data = json["data"] as? [String: Any],
              (data["hasResource"] as? Bool) == true,
              let streams = data["streams"] as? [[String: Any]]
        else { return nil }

        let playable = streams
            .filter { ($0["url"] as? String)?.isEmpty == false }
            .sorted { (Int($0["resolutions"] as? String ?? "0") ?? 0) > (Int($1["resolutions"] as? String ?? "0") ?? 0) }
        guard !playable.isEmpty else { return nil }

        return [
            "streams": playable.map { stream in
                [
                    "url": stream["url"] as? String ?? "",
                    "resolutions": stream["resolutions"] as? String ?? "",
                    "duration": stream["duration"] as? Int ?? 0,
                ]
            },
            "referer": referer,
        ]
    }

    private func syncJSON(_ request: URLRequest) -> [String: Any]? {
        let semaphore = DispatchSemaphore(value: 0)
        var result: [String: Any]?
        URLSession.shared.dataTask(with: request) { data, _, _ in
            if let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                result = json
            }
            semaphore.signal()
        }.resume()
        _ = semaphore.wait(timeout: .now() + 12)
        return result
    }

    // MARK: - Matching, ported from the Supabase function

    private func normalize(_ value: String) -> String {
        value.lowercased()
            .replacingOccurrences(of: #"\[[^\]]*\]"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\bs\d+(\s*-\s*s\d+)?\b"#, with: " ", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: #"[^a-z0-9]+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    private func seasonRange(_ title: String) -> (Int, Int)? {
        if let range = title.range(of: #"\bS(\d+)\s*-\s*S(\d+)\b"#, options: [.regularExpression, .caseInsensitive]) {
            let numbers = title[range].components(separatedBy: CharacterSet.decimalDigits.inverted).compactMap { Int($0) }
            if numbers.count >= 2 { return (numbers[0], numbers[1]) }
        }
        if let single = title.range(of: #"\bS(\d+)\b"#, options: [.regularExpression, .caseInsensitive]) {
            let numbers = title[single].components(separatedBy: CharacterSet.decimalDigits.inverted).compactMap { Int($0) }
            if let first = numbers.first { return (first, first) }
        }
        return nil
    }

    private func yearOf(_ value: String?) -> Int {
        guard let value, let range = value.range(of: #"\b(19|20)\d{2}\b"#, options: .regularExpression) else { return 0 }
        return Int(value[range]) ?? 0
    }

    private static let dubs: [(String, String)] = [
        ("hindi", "hi"), ("english", "en"), ("tamil", "ta"), ("telugu", "te"), ("malayalam", "ml"), ("kannada", "kn"),
        ("bengali", "bn"), ("bangla", "bn"), ("marathi", "mr"), ("punjabi", "pa"), ("gujarati", "gu"), ("urdu", "ur"),
        ("korean", "ko"), ("japanese", "ja"), ("chinese", "zh"), ("spanish", "es"), ("french", "fr"), ("indonesian", "id"), ("arabic", "ar"),
    ]

    /** The dub a title is, from the tag in its name; untagged, the film's own language. */
    static func dubOf(_ title: String, original: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: #"\[([^\]]+)\]"#) else { return original.isEmpty ? nil : original }
        let range = NSRange(title.startIndex..., in: title)
        for match in regex.matches(in: title, range: range) {
            guard let inside = Range(match.range(at: 1), in: title) else { continue }
            let lower = title[inside].lowercased()
            for (word, code) in dubs where lower.contains(word) { return code }
        }
        return original.isEmpty ? nil : original
    }

    static func languageName(_ code: String) -> String {
        guard let word = dubs.first(where: { $0.1 == code })?.0 else { return "Hindi" }
        return word.prefix(1).uppercased() + word.dropFirst()
    }

    private func score(_ item: [String: Any], title: String, type: String, season: Int, year: Int, lang: String) -> Int {
        let raw = item["title"] as? String ?? ""
        let wanted = normalize(title)
        let candidate = normalize(raw)
        if wanted.isEmpty || candidate.isEmpty { return -1 }

        var value: Int
        if candidate == wanted { value = 100 }
        else if candidate.hasPrefix(wanted) || wanted.hasPrefix(candidate) { value = 60 }
        else if candidate.contains(wanted) || wanted.contains(candidate) { value = 30 }
        else { return -1 }

        // A title tagged with the asked-for dub is that dub for certain.
        if let word = Self.dubs.first(where: { $0.1 == lang })?.0, raw.lowercased().contains("[" + word) { value += 40 }

        let itemYear = yearOf(item["releaseDate"] as? String)
        if year > 0 && itemYear > 0 {
            let diff = abs(year - itemYear)
            if type == "tv" {
                if diff <= 1 { value += 20 }
                else if diff <= 10 { value += 5 }
                else { value -= 20 }
            } else if diff <= 1 {
                value += 20
            } else if diff <= 3 {
                value += 5
            } else {
                value -= 60
            }
        }

        if type == "tv", let range = seasonRange(raw) {
            if season >= range.0 && season <= range.1 { value += 30 }
            else { value -= 20 }
        }

        return value
    }

    private func encode(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
    }
}

/**
 * Copies a URLSession response straight to the socket, chunk by chunk.
 *
 * `URLSession`'s completion handler buffers the whole body, which for a 1.4 GB
 * film is not an option. The delegate receives each chunk as it arrives and
 * writes it to the connection, so playback starts on the first bytes.
 */
private final class StreamDelegate: NSObject, URLSessionDataDelegate {
    private let connection: NWConnection
    private var headSent = false

    init(connection: NWConnection) {
        self.connection = connection
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            connection.cancel()
            return
        }

        var head = "HTTP/1.1 \(http.statusCode) OK\r\n"
        head += "Access-Control-Allow-Origin: *\r\n"
        head += "Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n"
        for name in ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"] {
            if let value = http.value(forHTTPHeaderField: name) {
                head += "\(name): \(value)\r\n"
            }
        }
        head += "Connection: close\r\n\r\n"
        connection.send(content: Data(head.utf8), completion: .contentProcessed { _ in })
        headSent = true
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        connection.send(content: data, completion: .contentProcessed { _ in })
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        connection.send(content: nil, contentContext: .defaultMessage, isComplete: true, completion: .contentProcessed { _ in
            self.connection.cancel()
        })
        session.invalidateAndCancel()
    }
}
