import AppIntents
import CoreSpotlight
import Foundation
import T3Platform

/// Connects the shared intents to the JS runtime and keeps Siri and Spotlight in step with the catalog.
enum T3IntentsBridge {
  static func install() {
    T3IntentDispatch.handler = { request in
      try await T3AppEvents.shared.dispatchIntent(request)
    }
    NotificationCenter.default.addObserver(
      forName: T3AppEvents.intentCatalogDidChange,
      object: nil,
      queue: nil
    ) { _ in
      Task { await catalogDidChange() }
    }
  }

  private static func catalogDidChange() async {
    T3AppShortcuts.updateAppShortcutParameters()
    if #available(iOS 18.0, *) {
      let threads = T3IntentCatalog.load().threads.map(ThreadEntity.init)
      try? await CSSearchableIndex.default().deleteAppEntities(ofType: ThreadEntity.self)
      try? await CSSearchableIndex.default().indexAppEntities(threads)
    }
  }
}
