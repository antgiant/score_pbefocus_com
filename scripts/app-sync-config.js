/**
 * Cloud folder sync configuration.
 *
 * Fill in the client IDs after creating the Google and Microsoft app
 * registrations (see SYNC_SETUP.md). Empty values mean "not set up": the
 * Storage & Sync dialog then shows that provider as unavailable.
 * Client IDs are public identifiers, not secrets.
 */
var FOLDER_SYNC_CONFIG = {
  // The shared "PBE Focus" registrations used by every pbefocus.com app.
  google: {
    clientId: "332648473500-9b047fgob7vmt7j0nm3ut6gguumsqlur.apps.googleusercontent.com",
    apiKey: "AIzaSyAXzux3Lbfd_fHp2efZTH7E-m5EKLZCxdg", // Picker-only key, restricted to the pbefocus.com origins
    appId: "332648473500"
  },
  microsoft: {
    clientId: "86d550b4-029b-4b45-abf0-c8a56aa5bffe",
    authority: "https://login.microsoftonline.com/common"
  }
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = FOLDER_SYNC_CONFIG;
}
