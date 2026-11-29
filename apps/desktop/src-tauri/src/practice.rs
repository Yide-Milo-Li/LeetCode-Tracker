//! A remote LeetCode view beside the trusted renderer. The renderer owns its lifetime and layout.
use reqwest::Url;
use serde::Deserialize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, PhysicalPosition, PhysicalSize, Rect,
    WebviewBuilder, WebviewUrl, WebviewWindowBuilder,
};

/// Label prefix of the practice view. Each open gets a new label: closing is asynchronous, and a
/// view that shared its label with a predecessor still being closed could be left registered
/// without a native view, refusing every later command.
const LABEL: &str = "practice-page";
static PAGE_COUNT: AtomicUsize = AtomicUsize::new(0);
static PAGE_LABEL: Mutex<Option<String>> = Mutex::new(None);

/// The practice view that is open now, if any.
fn page(app: &AppHandle) -> Option<tauri::Webview> {
    let label = PAGE_LABEL.lock().ok()?.clone()?;
    app.get_webview(&label)
}
/// Label prefix of sign-in popups. Each popup gets a new label, so a replacement never waits for
/// the window it replaces to finish closing.
const SIGN_IN: &str = "practice-sign-in";
static SIGN_IN_COUNT: AtomicUsize = AtomicUsize::new(0);
/// Shortest gap between two links the practice page hands to the system browser, so a page
/// cannot flood the desktop with browser tabs.
const EXTERNAL_LINK_GAP: Duration = Duration::from_secs(1);
static LAST_EXTERNAL_LINK: Mutex<Option<Instant>> = Mutex::new(None);

fn standard_https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

/// The stand-in for leetcode.com that the native tests serve on this machine, so they do not
/// depend on the real site answering. Only the test build accepts it.
#[cfg(feature = "desktop-e2e")]
fn test_site(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(38917)
        && url.username().is_empty()
        && url.password().is_none()
}

/// The embedded view supports leetcode.com only. Links to other LeetCode sites open in the
/// system browser.
fn leetcode(url: &Url) -> bool {
    #[cfg(feature = "desktop-e2e")]
    if test_site(url) {
        return true;
    }
    standard_https(url) && url.host_str() == Some("leetcode.com")
}

fn sign_in(url: &Url) -> bool {
    standard_https(url)
        && match url.host_str() {
            Some("leetcode.com") => url.path().starts_with("/accounts/"),
            Some("github.com") => {
                url.path() == "/login"
                    || url.path().starts_with("/login/")
                    || url.path().starts_with("/sessions/")
                    || url.path() == "/session"
            }
            Some("accounts.google.com") => true,
            _ => false,
        }
}

/// Frames LeetCode and its sign-in pages embed: blank frames, human-verification challenges
/// and editorial videos.
///
/// WKWebView reports subframe loads to the same navigation filter as the page, so on macOS a
/// filter limited to LeetCode would cancel these and leave sign-in or verification stuck.
/// WebView2 filters only the page. Allowing them as a page is harmless: the practice views have
/// no IPC access, and every further navigation is filtered again.
fn embedded_frame(url: &Url) -> bool {
    if url.scheme() == "about" {
        return matches!(url.path(), "blank" | "srcdoc");
    }
    standard_https(url)
        && match url.host_str() {
            Some("challenges.cloudflare.com") => true,
            Some("www.google.com" | "www.recaptcha.net") => url.path().starts_with("/recaptcha/"),
            Some("www.youtube.com" | "www.youtube-nocookie.com") => {
                url.path().starts_with("/embed/")
            }
            Some("player.vimeo.com") => url.path().starts_with("/video/"),
            _ => false,
        }
}

/// A sign-in popup that returns to LeetCode proper has finished: the site sends the browser
/// there only after it set the session.
fn sign_in_finished(url: &Url) -> bool {
    leetcode(url) && !sign_in(url)
}

/// Where the practice view may load: LeetCode, its sign-in pages and the frames they embed.
fn allowed(url: &Url) -> bool {
    leetcode(url) || sign_in(url) || embedded_frame(url)
}

/// Open a link that leaves LeetCode in the system browser, at most once per
/// [`EXTERNAL_LINK_GAP`]. Only plain HTTPS addresses qualify.
fn open_elsewhere(url: &Url) {
    if !standard_https(url) {
        return;
    }
    let now = Instant::now();
    let Ok(mut last) = LAST_EXTERNAL_LINK.lock() else {
        return;
    };
    if last.is_some_and(|at| now.duration_since(at) < EXTERNAL_LINK_GAP) {
        return;
    }
    *last = Some(now);
    drop(last);
    let _ = crate::open_in_system_browser(url);
}

/// Problem pages, including a contest's copy of a problem. Both name the catalog slug.
fn problem_slug(url: &Url) -> Option<&str> {
    let path = url.path();
    let rest = match path.strip_prefix("/contest/") {
        Some(contest) => {
            let (_, rest) = contest.split_once('/')?;
            rest
        }
        None => path.strip_prefix('/')?,
    };
    let slug = rest.strip_prefix("problems/")?.split('/').next()?;
    (!slug.is_empty() && slug.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'))
        .then_some(slug)
}

fn problem_url(value: &str) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|_| "Invalid problem URL")?;
    if leetcode(&url) && problem_slug(&url).is_some() {
        Ok(url)
    } else {
        Err("Invalid problem URL".into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Viewport {
    // The page slot and the full renderer width, all measured in CSS pixels.
    width: f64,
    height: f64,
    viewport_width: f64,
}

impl Viewport {
    fn bounds(&self, size: PhysicalSize<u32>) -> Result<Rect, String> {
        if ![self.width, self.height, self.viewport_width]
            .iter()
            .all(|n| n.is_finite() && *n > 0.0)
            || self.width > self.viewport_width
        {
            return Err("Invalid practice layout".into());
        }
        // WebKit excludes the macOS title bar from its CSS viewport; the native parent can
        // extend underneath it. Width gives the CSS-to-device scale on both platforms. The
        // bottom of the page slot coincides with the bottom of the native client area.
        let scale = f64::from(size.width) / self.viewport_width;
        let width = (self.width * scale).round() as u32;
        let height = ((self.height * scale).round() as u32).min(size.height);
        Ok(Rect {
            position: PhysicalPosition::new(0, (size.height - height) as i32).into(),
            size: PhysicalSize::new(width.max(1), height.max(1)).into(),
        })
    }
}

#[tauri::command]
pub async fn practice_open(app: AppHandle, url: String, viewport: Viewport) -> Result<(), String> {
    let url = problem_url(&url)?;
    let main = app.get_webview("main").ok_or("Missing main view")?;
    let window = main.window();
    let bounds = viewport.bounds(window.inner_size().map_err(|e| e.to_string())?)?;
    close_views(&app)?;
    let popup_app = app.clone();
    let link_app = app.clone();
    let label = format!("{LABEL}-{}", PAGE_COUNT.fetch_add(1, Ordering::Relaxed));
    if let Ok(mut current) = PAGE_LABEL.lock() {
        *current = Some(label.clone());
    }
    let builder = WebviewBuilder::new(label, WebviewUrl::External(url))
        .zoom_hotkeys_enabled(false)
        .on_new_window(move |target, features| {
            if !sign_in(&target) {
                // A new tab that leaves the sign-in flow belongs in the system browser.
                open_elsewhere(&target);
                return NewWindowResponse::Deny;
            }
            // A new attempt replaces an abandoned one, which would otherwise block every retry.
            close_sign_in(&popup_app);
            let label = format!("{SIGN_IN}-{}", SIGN_IN_COUNT.fetch_add(1, Ordering::Relaxed));
            // WebKit needs the opener's window features for a federated sign-in callback.
            let done_app = popup_app.clone();
            let done_label = label.clone();
            let popup = WebviewWindowBuilder::new(&popup_app, label, WebviewUrl::External(target))
                .window_features(features)
                .title("LeetCode")
                .on_navigation(move |next| {
                    if sign_in_finished(next) {
                        finish_sign_in(&done_app, &done_label);
                        return false;
                    }
                    allowed(next)
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build();
            match popup {
                Ok(window) => NewWindowResponse::Create { window },
                Err(_) => NewWindowResponse::Deny,
            }
        })
        .on_navigation(move |next| {
            if next.origin().ascii_serialization() == "https://lct-shortcut.invalid" {
                match next.path() {
                    "/ask" => {
                        let _ = main.set_focus();
                        let _ = main.eval("window.dispatchEvent(new Event('lct-practice-shortcut'))");
                    }
                    "/larger" | "/smaller" | "/reset" => {
                        let direction = &next.path()[1..];
                        let _ = main.eval(format!("window.dispatchEvent(new CustomEvent('lct-practice-zoom', {{detail:'{direction}'}}))"));
                    }
                    "/open" => follow_link(&link_app, next),
                    _ => {}
                }
                return false;
            }
            allowed(next)
        })
        // Only the explicit shortcut crosses views. Page contents, editor input and cookies stay on the site.
        .initialization_script(include_str!("practice-shortcut.js"));
    window
        .add_child(builder, bounds.position, bounds.size)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn practice_layout(
    app: AppHandle,
    viewport: Option<Viewport>,
    focus_page: bool,
    zoom: Option<f64>,
) -> Result<(), String> {
    let view = page(&app).ok_or("Practice page is closed")?;
    if let Some(zoom) = zoom {
        if !(0.8..=2.0).contains(&zoom) {
            return Err("Invalid page zoom".into());
        }
        view.set_zoom(zoom).map_err(|e| e.to_string())?;
    }
    if let Some(viewport) = viewport {
        let size = view.window().inner_size().map_err(|e| e.to_string())?;
        view.set_bounds(viewport.bounds(size)?)
            .map_err(|e| e.to_string())?;
        view.show().map_err(|e| e.to_string())?;
        if focus_page {
            view.set_focus().map_err(|e| e.to_string())?;
            view.eval("window.dispatchEvent(new Event('lct-practice-return'))")
                .map_err(|e| e.to_string())?;
        }
    } else {
        view.hide().map_err(|e| e.to_string())?;
        if let Some(main) = app.get_webview("main") {
            main.set_focus().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Only the canonical problem link crosses the boundary, including after same-document navigation.
fn current_problem_link(url: &Url) -> Option<String> {
    if !leetcode(url) {
        return None;
    }
    Some(format!(
        "{}/problems/{}/",
        url.origin().ascii_serialization(),
        problem_slug(url)?
    ))
}

#[tauri::command]
pub async fn practice_location(app: AppHandle) -> Result<Option<String>, String> {
    let view = page(&app).ok_or("Practice page is closed")?;
    let current = view.url().map_err(|e| e.to_string())?;
    Ok(current_problem_link(&current))
}

// The embedded WebDriver cannot target a child of a multi-webview window.
#[cfg(feature = "desktop-e2e")]
#[tauri::command]
pub async fn practice_test_history(app: AppHandle, back: bool) -> Result<(), String> {
    let view = page(&app).ok_or("Practice page is closed")?;
    view.eval(if back {
        "history.back()"
    } else {
        "history.pushState(null, '', '/problems/add-two-numbers/description/')"
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn practice_close(app: AppHandle) -> Result<(), String> {
    close_views(&app)
}

/// Destroy every sign-in popup; one that is already closing is skipped.
fn close_sign_in(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with(SIGN_IN) {
            let _ = window.destroy();
        }
    }
}

/// Close a finished sign-in popup and reload the practice page so it shows the signed-in
/// session. Neither platform closes the popup reliably when the page asks, so the host does it.
/// The work waits until the popup's navigation callback has returned.
fn finish_sign_in(app: &AppHandle, label: &str) {
    let handle = app.clone();
    let label = label.to_owned();
    let _ = app.run_on_main_thread(move || {
        if let Some(popup) = handle.get_webview_window(&label) {
            let _ = popup.destroy();
        }
        if let Some(view) = page(&handle) {
            if let Ok(current) = view.url() {
                let _ = view.navigate(current);
            }
        }
    });
}

/// A link the page script routed here because it leaves LeetCode. Pages the view may load
/// still open in place, such as a sign-in provider; every other HTTPS link opens in the system
/// browser. Navigation waits until the current navigation callback has returned.
fn follow_link(app: &AppHandle, request: &Url) {
    let Some(target) = request
        .query_pairs()
        .find(|(name, _)| name == "url")
        .and_then(|(_, value)| Url::parse(&value).ok())
    else {
        return;
    };
    if !allowed(&target) {
        open_elsewhere(&target);
        return;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(view) = page(&handle) {
            let _ = view.navigate(target);
        }
    });
}

pub fn close_views(app: &AppHandle) -> Result<(), String> {
    close_sign_in(app);
    if let Ok(mut current) = PAGE_LABEL.lock() {
        *current = None;
    }
    for (label, view) in app.webviews() {
        if label.starts_with(LABEL) {
            view.close().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn location_exposes_only_a_trusted_problem_link() {
        for (url, expected) in [
            (
                "https://leetcode.com/problems/two-sum/submissions/123/?from=x#code",
                Some("https://leetcode.com/problems/two-sum/"),
            ),
            ("https://leetcode.cn/problems/two-sum/", None),
            (
                "https://leetcode.com/accounts/login/?next=/problems/test/",
                None,
            ),
            ("https://leetcode.com.evil.test/problems/test/", None),
            (
                "https://leetcode.com/contest/weekly-contest-400/problems/two-sum/description/",
                Some("https://leetcode.com/problems/two-sum/"),
            ),
            ("https://leetcode.com/contest/weekly-contest-400/", None),
            ("https://leetcode.com/contest/problems/two-sum/", None),
            ("https://leetcode.com/discuss/problems/two-sum/", None),
        ] {
            assert_eq!(
                current_problem_link(&Url::parse(url).unwrap()).as_deref(),
                expected
            );
        }
    }
    #[test]
    fn page_slot_stays_below_the_toolbar_with_or_without_window_chrome() {
        let slot = Viewport {
            width: 1200.0,
            height: 717.0,
            viewport_width: 1600.0,
        };
        for (parent_height, top) in [(1600, 166), (1536, 102)] {
            let bounds = slot.bounds(PhysicalSize::new(3200, parent_height)).unwrap();
            assert_eq!(
                bounds.position.to_physical::<i32>(2.0),
                PhysicalPosition::new(0, top)
            );
            assert_eq!(
                bounds.size.to_physical::<u32>(2.0),
                PhysicalSize::new(2400, 1434)
            );
        }
    }

    #[test]
    fn practice_starts_only_on_problem_pages() {
        for value in [
            "https://leetcode.com/problems/two-sum/",
            "https://leetcode.com/problems/two-sum/description/",
        ] {
            assert!(problem_url(value).is_ok());
        }
        for value in [
            "https://leetcode.com/",
            "https://leetcode.cn/problems/two-sum/",
            "https://leetcode.com/problems/",
            "https://github.com/problems/test/",
            "https://leetcode.com.evil.test/problems/test/",
            "https://name@leetcode.com/problems/test/",
            "https://leetcode.com:8080/problems/test/",
            "http://leetcode.com/problems/test/",
        ] {
            assert!(problem_url(value).is_err());
        }
    }

    #[test]
    fn sign_in_pages_are_limited_and_finish_on_the_site_proper() {
        for value in [
            "https://leetcode.com/accounts/login/?next=/problems/two-sum/",
            "https://leetcode.com/accounts/github/login/callback/?code=synthetic",
            "https://github.com/login",
            "https://github.com/login/oauth/authorize?client_id=synthetic",
            "https://github.com/sessions/two-factor/app",
            "https://github.com/session",
            "https://accounts.google.com/o/oauth2/v2/auth",
        ] {
            let url = Url::parse(value).unwrap();
            assert!(sign_in(&url), "{value}");
            assert!(!sign_in_finished(&url), "{value}");
        }
        for value in [
            "https://github.com/synthetic/repository",
            "https://github.com/loginx",
            "https://leetcode.cn/accounts/login/",
            "https://accounts.google.com.evil.test/",
            "http://github.com/login",
        ] {
            let url = Url::parse(value).unwrap();
            assert!(!sign_in(&url), "{value}");
            assert!(!sign_in_finished(&url), "{value}");
        }
        for value in [
            "https://leetcode.com/",
            "https://leetcode.com/problems/two-sum/",
        ] {
            assert!(sign_in_finished(&Url::parse(value).unwrap()), "{value}");
        }
    }

    #[test]
    fn only_plain_links_off_leetcode_leave_the_view() {
        for (value, stays) in [
            ("https://leetcode.com/discuss/", true),
            ("https://github.com/login", true),
            ("https://leetcode.cn/problems/two-sum/", false),
            ("https://en.wikipedia.org/wiki/Graph", false),
        ] {
            assert_eq!(allowed(&Url::parse(value).unwrap()), stays, "{value}");
        }
        for value in [
            "http://example.test/",
            "https://user@example.test/",
            "https://example.test:8443/",
            "file:///C:/synthetic",
        ] {
            assert!(!standard_https(&Url::parse(value).unwrap()), "{value}");
        }
    }

    #[test]
    fn embedded_frames_allow_only_known_challenges_and_players() {
        for value in [
            "about:blank",
            "about:srcdoc",
            "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/",
            "https://www.google.com/recaptcha/api2/anchor?k=synthetic",
            "https://www.recaptcha.net/recaptcha/api2/bframe",
            "https://www.youtube.com/embed/synthetic",
            "https://www.youtube-nocookie.com/embed/synthetic",
            "https://player.vimeo.com/video/123",
        ] {
            assert!(embedded_frame(&Url::parse(value).unwrap()), "{value}");
        }
        for value in [
            "about:config",
            "https://www.google.com/search?q=recaptcha",
            "https://www.youtube.com/watch?v=synthetic",
            "https://vimeo.com/123",
            "https://challenges.cloudflare.com.evil.test/",
            "http://challenges.cloudflare.com/",
            "https://user@www.google.com/recaptcha/api2/anchor",
            "https://en.wikipedia.org/wiki/Graph",
        ] {
            assert!(!embedded_frame(&Url::parse(value).unwrap()), "{value}");
        }
    }
}
