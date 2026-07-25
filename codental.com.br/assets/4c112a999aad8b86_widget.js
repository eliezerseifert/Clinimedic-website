(function () {
  "use strict";

  if (window.Signal) {
    if (window.SignalConfig) {
      window.Signal.boot(window.SignalConfig);
    } else {
      console.warn("Signal widget already initialized");
    }
    return;
  }

  // Cookie helpers
  function getCookie(name) {
    const value = `; ${document.cookie}`;
    const parts = value.split(`; ${name}=`);
    if (parts.length === 2) return parts.pop().split(";").shift();
    return null;
  }

  // Two-level TLDs where the second-to-last segment is part of the TLD
  const TWO_LEVEL_TLDS = ["com", "co", "org", "net", "gov", "edu", "mil"];

  function getBaseDomain() {
    const hostParts = window.location.hostname.split(".");
    // For two-level TLDs like .com.br, .co.uk, take last 3 parts; otherwise last 2
    const isTwoLevelTLD =
      hostParts.length > 2 &&
      TWO_LEVEL_TLDS.includes(hostParts[hostParts.length - 2]);
    const domainSegments = isTwoLevelTLD ? 3 : 2;
    return hostParts.length > domainSegments
      ? "." + hostParts.slice(-domainSegments).join(".")
      : "." + window.location.hostname;
  }

  function setCookie(name, value, days = 365) {
    const expires = new Date(Date.now() + days * 864e5).toUTCString();
    const baseDomain = getBaseDomain();
    document.cookie = `${name}=${value}; expires=${expires}; path=/; domain=${baseDomain}; SameSite=Lax`;
  }

  function deleteCookie(name) {
    document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;`;
    document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/; domain=${getBaseDomain()};`;
  }

  function debounce(fn, delay) {
    let timer = null;
    return function (...args) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn.apply(this, args);
      }, delay);
    };
  }

  const LARGE_POST_BACKDROP_DISMISS_DELAY_MS = 1200;

  // Identify calls are cached so unchanged identities don't re-POST /identify
  // on every page load (which trips server-side rate limits on busy sites).
  const IDENTIFY_CACHE_KEY = "signal_identify_cache";
  const IDENTIFY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const IDENTIFY_MAX_RETRIES = 3;
  const IDENTIFY_RETRY_BASE_DELAY_MS = 15000;

  function hashString(str) {
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
    }
    return String(hash);
  }

  class SignalWidget {
    static userDataFromConfig(config = {}, includeMissing = true) {
      const userData = {
        userId: config.userId || null,
        email: config.email || null,
        name: config.name || null,
        company: config.company || null,
        phone: config.phone || null,
        signed_up_at: config.signed_up_at || null,
        custom_data: config.custom_data || null,
        userHash: config.userHash || null,
      };
      if (includeMissing) return userData;

      const presentUserData = {};
      [
        [ "userId", "userId" ],
        [ "email", "email" ],
        [ "name", "name" ],
        [ "company", "company" ],
        [ "phone", "phone" ],
        [ "signed_up_at", "signed_up_at" ],
        [ "custom_data", "custom_data" ],
        [ "userHash", "userHash" ],
      ].forEach(([configKey, userDataKey]) => {
        if (Object.prototype.hasOwnProperty.call(config, configKey)) {
          presentUserData[userDataKey] = userData[userDataKey];
        }
      });
      return presentUserData;
    }

    static identityValue(userData = {}) {
      return userData.userId || userData.email || null;
    }

    constructor(config) {
      this.config = {
        appId: config.appId,
        apiUrl: config.apiUrl || window.location.origin,
        brandColor: config.brandColor || "#0066FF",
        welcomeText: config.welcomeText || "Olá! Como podemos te ajudar hoje?",
        embedded: config.embedded === true,
        // Name of the URL query param that holds the current company id (the
        // host app's company identifier). Read on each page view/event so widget
        // content is scoped to the company the user is logged into right now.
        // Set to null/"" to disable URL-based company scoping.
        companyUrlParam:
          config.companyUrlParam === undefined ? "company_id" : config.companyUrlParam,
        userData: SignalWidget.userDataFromConfig(config),
      };

      this.sessionToken = this.getOrCreateSessionToken();
      this.isOpen =
        this.config.embedded ||
        localStorage.getItem("signal_widget_open") === "true";
      this.unreadCount = parseInt(
        localStorage.getItem("signal_unread_count") || "0",
        10,
      );
      this.unreadByConversation = this.loadUnreadByConversation();
      this.unreadCount = this.totalUnreadCount() || this.unreadCount;
      this.launcherIframe = null;
      this.messengerIframe = null;
      this.lightbox = null;
      this.videoLightbox = null;
      this.outboundContainer = null;
      this.largePostShownAt = 0;
      this.currentOutboundMessage = null;
      this.outboundExpanded = false;
      this.floatingSurface = { type: "none" };
      this.outboundQueue = [];
      this.dismissedOutboundIds = JSON.parse(
        localStorage.getItem("signal_dismissed_outbound") || "[]",
      );
      this.messagePreviewContainer = null;
      this.currentMessagePreview = null;
      this.messengerReady = false;
      this.pendingMessengerMessages = [];
      this.audioContext = null;
      this.audioUnlocked = false;
      this.originalTitle = null;
      this.titleFlashInterval = null;
      this.titleFlashState = false;
      this.identifyRetryTimer = null;
      this.init();
    }

    getOrCreateSessionToken() {
      let token = getCookie("signal_session_token");
      if (!token) {
        token = localStorage.getItem("signal_session_token");
        if (token) {
          setCookie("signal_session_token", token);
          localStorage.removeItem("signal_session_token");
        } else {
          token =
            "session_" +
            Math.random().toString(36).substr(2, 9) +
            Date.now().toString(36);
          setCookie("signal_session_token", token);
        }
      }
      return token;
    }

    async init() {
      this.createLauncherIframe();
      this.createMessengerIframe();
      this.createLightbox();
      this.createVideoLightbox();
      this.createOutboundContainer();
      this.createMessagePreviewContainer();
      this.setupMessageListener();
      // Identify must complete before any API calls that require a valid session token
      await this.identify();

      this.setupPageViewTracking();

      // Unified Escape key handler for all overlays
      this._escapeHandler = (e) => {
        if (e.key !== "Escape") return;
        if (this.largePostOverlay?.style.display === "flex") {
          this.dismissLargePost();
        } else if (this.videoLightbox?.style.display === "flex") {
          this.closeVideoLightbox();
        } else if (this.lightbox?.style.display === "flex") {
          this.closeLightbox();
        }
      };
      document.addEventListener("keydown", this._escapeHandler);

      if (this.isOpen) {
        this.open();
      } else {
        // Restore message preview if exists and widget is closed
        this.restoreMessagePreview();
      }

      // Unlock audio on first user interaction (required by browsers)
      this.setupAudioUnlock();
    }

    restoreMessagePreview() {
      const savedPreview = localStorage.getItem("signal_message_preview");
      if (savedPreview && this.unreadCount > 0) {
        try {
          const message = JSON.parse(savedPreview);
          this.showMessagePreview(message);
        } catch (e) {
          localStorage.removeItem("signal_message_preview");
        }
      }
    }

    setupAudioUnlock() {
      const unlockAudio = () => {
        if (this.audioUnlocked) return;

        try {
          this.audioContext = new (
            window.AudioContext || window.webkitAudioContext
          )();
          // Create and play a silent buffer to unlock
          const buffer = this.audioContext.createBuffer(1, 1, 22050);
          const source = this.audioContext.createBufferSource();
          source.buffer = buffer;
          source.connect(this.audioContext.destination);
          source.start(0);
          this.audioUnlocked = true;
        } catch (e) {
          // Silent fail
        }

        // Remove listeners after unlocking
        document.removeEventListener("click", unlockAudio);
        document.removeEventListener("touchstart", unlockAudio);
        document.removeEventListener("keydown", unlockAudio);
      };

      document.addEventListener("click", unlockAudio);
      document.addEventListener("touchstart", unlockAudio);
      document.addEventListener("keydown", unlockAudio);
    }

    createLauncherIframe() {
      if (this.config.embedded) return;

      const iframe = document.createElement("iframe");
      const launcherParams = new URLSearchParams({
        brandColor: this.config.brandColor,
      });
      iframe.src = `${this.config.apiUrl}/widget/launcher?${launcherParams}`;
      iframe.style.cssText = `
        position: fixed;
        bottom: 20px;
        right: 20px;
        width: 56px;
        height: 56px;
        border: none;
        background: transparent;
        z-index: 2147483644;
      `;
      iframe.id = "signal-launcher";
      iframe.setAttribute("allowtransparency", "true");
      iframe.setAttribute("title", "Chat launcher");
      // Append to <html> instead of <body> so Turbo/Turbolinks body swaps don't remove widget elements
      document.documentElement.appendChild(iframe);
      this.launcherIframe = iframe;
    }

    createMessengerIframe() {
      if (this.messengerIframe) return;

      const fullscreenStyles = `
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
        max-height: none;
        border: none;
        border-radius: 0;
        box-shadow: none;
        z-index: 2147483645;
        display: none;
        background: white;
      `;
      const floatingStyles = `
        position: fixed;
        bottom: 100px;
        right: 20px;
        width: 380px;
        height: 600px;
        max-height: calc(100vh - 120px);
        border: none;
        border-radius: 16px;
        box-shadow: 0 5px 40px rgba(0,0,0,0.16);
        z-index: 2147483645;
        display: none;
        background: white;
      `;

      const iframe = document.createElement("iframe");
      iframe.id = "signal-messenger";
      iframe.src = `${this.config.apiUrl}/widget/messenger`;
      iframe.style.cssText = this.config.embedded ? fullscreenStyles : floatingStyles;
      iframe.setAttribute("title", "Chat messenger");
      iframe.setAttribute("allow", "display-capture");
      document.documentElement.appendChild(iframe);
      this.messengerIframe = iframe;

      // On mobile, the floating messenger expands to fullscreen via media query.
      // Uses !important to override the inline cssText set above.
      if (!this.config.embedded && !document.getElementById("signal-messenger-styles")) {
        const style = document.createElement("style");
        style.id = "signal-messenger-styles";
        style.textContent = `
          @media (max-width: 480px) {
            #signal-messenger {
              inset: 0 !important;
              width: 100vw !important;
              height: 90vh !important; /* fallback */
              height: 100svh !important;
              max-height: 90vh !important; /* fallback */
              max-height: 100svh !important;
              border-radius: 0 !important;
            }
          }
        `;
        document.documentElement.appendChild(style);
      }
    }

    createLightbox() {
      const overlay = document.createElement("div");
      overlay.id = "signal-lightbox";
      overlay.style.cssText = `
        position: fixed;
        inset: 0;
        background: rgba(0,0,0,0.9);
        z-index: 2147483647;
        display: none;
        align-items: center;
        justify-content: center;
        cursor: zoom-out;
      `;
      overlay.innerHTML = `
        <img style="max-width: 90%; max-height: 90%; object-fit: contain;" />
        <button style="position: absolute; top: 20px; right: 20px; background: none; border: none; color: white; font-size: 32px; cursor: pointer;">&times;</button>
      `;
      overlay.addEventListener("click", () => this.closeLightbox());
      document.documentElement.appendChild(overlay);
      this.lightbox = overlay;
    }

    openLightbox(url) {
      const img = this.lightbox.querySelector("img");
      img.src = url;
      this.lightbox.style.display = "flex";
    }

    closeLightbox() {
      this.lightbox.style.display = "none";
      this.lightbox.querySelector("img").src = "";
    }

    createVideoLightbox() {
      const overlay = document.createElement("div");
      overlay.id = "signal-video-lightbox";
      overlay.style.cssText = `
        position: fixed;
        inset: 0;
        background: rgba(0,0,0,0.9);
        z-index: 2147483647;
        display: none;
        align-items: center;
        justify-content: center;
      `;
      overlay.innerHTML = `
        <video controls style="max-width: 90%; max-height: 90%; outline: none;"></video>
        <button style="position: absolute; top: 20px; right: 20px; background: none; border: none; color: white; font-size: 32px; cursor: pointer;">&times;</button>
      `;
      overlay
        .querySelector("button")
        .addEventListener("click", () => this.closeVideoLightbox());
      // Close on overlay click (but not on video click)
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) {
          this.closeVideoLightbox();
        }
      });
      document.documentElement.appendChild(overlay);
      this.videoLightbox = overlay;
    }

    openVideoLightbox(url) {
      const video = this.videoLightbox.querySelector("video");
      video.src = url;
      this.videoLightbox.style.display = "flex";
      video.play().catch(() => {
        // Autoplay may be blocked
      });
    }

    closeVideoLightbox() {
      const video = this.videoLightbox.querySelector("video");
      video.pause();
      video.src = "";
      this.videoLightbox.style.display = "none";
    }

    createOutboundContainer() {
      // Add animation styles
      if (!document.getElementById("signal-outbound-styles")) {
        const style = document.createElement("style");
        style.id = "signal-outbound-styles";
        style.textContent = `
          @keyframes signal-slide-up {
            from { opacity: 0; transform: translateY(20px); }
            to { opacity: 1; transform: translateY(0); }
          }
          @keyframes signal-fade-in {
            from { opacity: 0; }
            to { opacity: 1; }
          }
          @keyframes signal-modal-up {
            from { opacity: 0; transform: translateY(40px) scale(0.97); }
            to { opacity: 1; transform: translateY(0) scale(1); }
          }
          .signal-outbound-card .signal-dismiss-btn {
            opacity: 0;
            transition: opacity 0.2s ease;
          }
          .signal-outbound-card:hover .signal-dismiss-btn {
            opacity: 1;
          }
          .signal-reaction-btn {
            width: 36px;
            height: 36px;
            border: none;
            background: transparent;
            border-radius: 8px;
            cursor: pointer;
            font-size: 24px;
            line-height: 1;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: background 0.15s ease, transform 0.15s ease;
          }
          .signal-reaction-btn:hover {
            background: #f3f4f6;
            transform: translateY(-1px);
          }
          .signal-reaction-btn.selected {
            background: #f3f4f6;
          }
          .signal-outbound-reactions {
            border-top: 1px solid #e5e7eb;
            background: white;
            box-sizing: border-box;
            display: flex;
            justify-content: center;
            gap: 12px;
            padding: 20px 24px;
          }
          .signal-outbound-body img {
            display: block;
            width: 100%;
            max-width: 100%;
            height: auto;
            border-radius: 12px;
            object-fit: contain;
          }
          .signal-outbound-body p:has(> img:first-child:last-child),
          .signal-outbound-body p:has(> a:first-child:last-child > img:first-child:last-child) {
            margin: 12px 0;
            line-height: 0;
          }
          .signal-outbound-body p {
            margin: 0 0 12px 0;
          }
          .signal-outbound-body pre,
          .signal-large-post-body pre {
            background: #F8F8F7;
            color: #111827;
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
            font-size: 0.875em;
            line-height: 1.6;
            padding: 16px;
            border: 0;
            border-radius: 12px;
            box-shadow: none;
            overflow-x: auto;
            white-space: pre-wrap;
          }
          .signal-outbound-body pre code,
          .signal-large-post-body pre code {
            background: transparent;
            color: inherit;
            font-family: inherit;
            font-size: inherit;
            padding: 0;
            border-radius: 0;
          }
          .signal-large-post-body img {
            width: calc(100% + 56px);
            max-width: none;
            display: block;
            margin: 0 -28px;
            border-radius: 0;
          }
          .signal-large-post-body p:has(> img:first-child:last-child),
          .signal-large-post-body p:has(> a:first-child:last-child > img:first-child:last-child) {
            margin-left: 0;
            margin-right: 0;
            line-height: 0;
          }
          .signal-large-post-body p {
            margin: 0 0 12px 0;
            line-height: 1.6;
          }
          .signal-large-post-body ul, .signal-large-post-body ol {
            margin: 0 0 12px 0;
            padding-left: 24px;
          }
          .signal-large-post-body li {
            margin-bottom: 4px;
            line-height: 1.6;
          }
          .signal-large-post-body h1, .signal-large-post-body h2, .signal-large-post-body h3 {
            font-weight: 600;
            text-align: center;
            margin: 16px 0 8px 0;
          }
          .signal-large-post-body a {
            color: #2563eb;
            text-decoration: underline;
          }
          .signal-outbound-body,
          .signal-large-post-body {
            color: #1f2937;
            line-height: 1.58;
            letter-spacing: 0;
          }
          .signal-outbound-body p,
          .signal-large-post-body p {
            margin: 0 0 14px 0;
            line-height: 1.58;
          }
          .signal-outbound-body p:last-child,
          .signal-large-post-body p:last-child {
            margin-bottom: 0;
          }
          .signal-outbound-body h1,
          .signal-large-post-body h1 {
            color: #2F80D8;
            font-size: 1.65rem;
            font-weight: 700;
            line-height: 1.15;
            margin: 18px 0 12px 0;
            text-align: left;
          }
          .signal-outbound-body h2,
          .signal-large-post-body h2 {
            color: #111827;
            font-size: 1.25rem;
            font-weight: 700;
            line-height: 1.25;
            margin: 16px 0 8px 0;
            text-align: left;
          }
          .signal-outbound-body h1:first-child,
          .signal-outbound-body h2:first-child,
          .signal-large-post-body h1:first-child,
          .signal-large-post-body h2:first-child {
            margin-top: 0;
          }
          .signal-outbound-body strong,
          .signal-large-post-body strong {
            color: #111827;
            font-weight: 700;
          }
          .signal-outbound-body em,
          .signal-large-post-body em {
            color: #374151;
            font-style: italic;
          }
          .signal-outbound-body a,
          .signal-large-post-body a {
            color: #2F80D8;
            font-weight: 500;
            text-decoration: underline;
            text-decoration-color: rgba(47, 128, 216, 0.45);
            text-decoration-thickness: 1.5px;
            text-underline-offset: 3px;
            word-break: break-word;
          }
          .signal-outbound-body a:hover,
          .signal-large-post-body a:hover {
            color: #1D64B7;
            text-decoration-color: currentColor;
          }
          .signal-outbound-body ul,
          .signal-outbound-body ol,
          .signal-large-post-body ul,
          .signal-large-post-body ol {
            margin: 8px 0 16px 0;
            padding-left: 1.35rem;
          }
          .signal-outbound-body ul,
          .signal-large-post-body ul {
            list-style-type: disc;
          }
          .signal-outbound-body ol,
          .signal-large-post-body ol {
            list-style-type: decimal;
          }
          .signal-outbound-body li,
          .signal-large-post-body li {
            display: list-item;
            margin: 0 0 6px 0;
            padding-left: 0.25rem;
            line-height: 1.55;
          }
          .signal-outbound-body li::marker,
          .signal-large-post-body li::marker {
            color: #6b7280;
            font-weight: 600;
          }
          .signal-outbound-body code,
          .signal-large-post-body code {
            background: #F3F4F6;
            color: #111827;
            border-radius: 6px;
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
            font-size: 0.9em;
            padding: 0.12rem 0.32rem;
          }
          .signal-outbound-body pre code,
          .signal-large-post-body pre code {
            background: transparent;
            color: inherit;
            font-family: inherit;
            font-size: inherit;
            padding: 0;
            border-radius: 0;
          }
          .signal-outbound-body img {
            margin: 12px 0;
          }
          .signal-large-post-body img {
            margin: 14px -28px;
          }
          .signal-close-btn:hover {
            background: #f3f4f6 !important;
          }
          @media (max-width: 640px) {
            #signal-outbound {
              left: 16px !important;
              right: 16px !important;
              bottom: 24px !important;
            }
            .signal-small-post-full {
              width: 100% !important;
            }
            .signal-large-post-modal {
              width: 100vw !important;
              max-width: none !important;
            }
          }
        `;
        document.head.appendChild(style);
      }

      const container = document.createElement("div");
      container.id = "signal-outbound";
      container.style.cssText = `
        position: fixed;
        bottom: 100px;
        right: 20px;
        z-index: 2147483643;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      `;
      document.documentElement.appendChild(container);
      this.outboundContainer = container;

      // Create large post overlay
      const overlay = document.createElement("div");
      overlay.id = "signal-large-post";
      overlay.style.cssText = `
        position: fixed;
        inset: 0;
        background: rgba(0,0,0,0.5);
        z-index: 2147483646;
        display: none;
        align-items: center;
        justify-content: center;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        animation: signal-fade-in 0.2s ease-out;
      `;
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) this.dismissLargePostFromBackdrop();
      });
      document.documentElement.appendChild(overlay);
      this.largePostOverlay = overlay;
    }

    createMessagePreviewContainer() {
      // Add hover styles for close button
      if (!document.getElementById("signal-message-preview-styles")) {
        const style = document.createElement("style");
        style.id = "signal-message-preview-styles";
        style.textContent = `
          @keyframes signal-preview-slide-up {
            from { opacity: 0; transform: translateY(20px); }
            to { opacity: 1; transform: translateY(0); }
          }
          .signal-preview-close {
            opacity: 0;
            transition: opacity 0.2s ease;
          }
          .signal-preview-card:hover .signal-preview-close {
            opacity: 1;
          }
        `;
        document.head.appendChild(style);
      }

      const container = document.createElement("div");
      container.id = "signal-message-preview";
      container.style.cssText = `
        position: fixed;
        bottom: 100px;
        right: 20px;
        z-index: 2147483643;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        display: none;
      `;
      document.documentElement.appendChild(container);
      this.messagePreviewContainer = container;
    }

    showMessagePreview(message) {
      if (!message || !this.setFloatingSurface("message_preview")) return;

      this.currentMessagePreview = message;
      localStorage.setItem("signal_message_preview", JSON.stringify(message));

      const plainBody = this.stripHtml(message.body);
      const maxLength = 60;
      const truncatedBody =
        plainBody.length > maxLength
          ? plainBody.substring(0, maxLength) + "..."
          : plainBody;

      const authorName = message.author_name || 'Suporte';
      const resolvedAvatar = this.resolveUrl(message.author_avatar);
      const avatarHtml = resolvedAvatar
        ? `<img src="${this.escapeHtml(resolvedAvatar)}" style="width: 100%; height: 100%; object-fit: cover; border-radius: 50%;" />`
        : this.buildAvatarHtml(authorName, null, 40, false);

      this.messagePreviewContainer.innerHTML = `
        <div class="signal-preview-card" style="
          position: relative;
          width: 340px;
          height: 66px;
          background: white;
          border-radius: 12px;
          border: 1px solid #E5E7EB;
          box-shadow: 0 5px 40px rgba(0,0,0,0.16);
          overflow: visible;
          cursor: pointer;
          animation: signal-preview-slide-up 0.3s ease-out;
          display: flex;
          align-items: center;
          padding: 0 16px;
          padding-right: 40px;
          box-sizing: border-box;
        " onclick="window.Signal.instance.openFromPreview()">
          <div style="display: flex; align-items: center; gap: 12px; min-width: 0; overflow: hidden;">
            <div style="
              width: 40px;
              height: 40px;
              border-radius: 50%;
              background: #F3F4F6;
              flex-shrink: 0;
              display: flex;
              align-items: center;
              justify-content: center;
              overflow: hidden;
            ">
              ${avatarHtml}
            </div>
            <div style="flex: 1; min-width: 0;">
              <p style="margin: 0; font-size: 14px; color: #111; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${this.escapeHtml(truncatedBody)}</p>
              <p style="margin: 4px 0 0 0; font-size: 13px; color: #6B7280;">${this.escapeHtml(authorName)} · Agora</p>
            </div>
          </div>
          <button class="signal-preview-close" onclick="event.stopPropagation(); window.Signal.instance.dismissMessagePreview()" style="
            position: absolute;
            top: -8px;
            right: -8px;
            width: 24px;
            height: 24px;
            border: 1px solid #E5E7EB;
            background: white;
            border-radius: 50%;
            cursor: pointer;
            color: #6B7280;
            font-size: 16px;
            line-height: 1;
            padding: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            box-shadow: 0 2px 4px rgba(0,0,0,0.1);
          ">&times;</button>
        </div>
      `;
      this.messagePreviewContainer.style.display = "block";
      this.startTitleFlash(authorName);
    }

    dismissMessagePreview() {
      this.hideMessagePreview({ stopTitleFlash: true });
      if (this.floatingSurface?.type === "message_preview") {
        this.floatingSurface = { type: "none" };
      }
    }

    clearMessagePreview() {
      this.hideMessagePreview();
      if (this.floatingSurface?.type === "message_preview") {
        this.floatingSurface = { type: "none" };
      }
    }

    hideMessagePreview(options = {}) {
      if (this.messagePreviewContainer) {
        this.messagePreviewContainer.innerHTML = "";
        this.messagePreviewContainer.style.display = "none";
      }
      this.currentMessagePreview = null;
      localStorage.removeItem("signal_message_preview");
      if (options.stopTitleFlash) {
        this.stopTitleFlash();
      }
    }

    isOutboundSurface(type) {
      return [
        "outbound_snippet",
        "outbound_full_card",
        "outbound_full_small_post",
        "outbound_large_modal",
      ].includes(type);
    }

    setFloatingSurface(type) {
      const currentType = this.floatingSurface?.type || "none";

      if (type === "message_preview") {
        if (this.isOpen || this.currentOutboundMessage || this.isOutboundSurface(currentType)) {
          return false;
        }
        this.hideOutboundUI({ resetState: true });
      } else if (this.isOutboundSurface(type)) {
        this.hideMessagePreview({ stopTitleFlash: true });
        if (type === "outbound_large_modal") {
          this.hideOutboundCard();
          this.outboundExpanded = false;
        } else {
          this.hideLargePostOverlay();
        }
      } else if (type === "messenger") {
        this.hideMessagePreview({ stopTitleFlash: true });
        this.hideOutboundUI({ resetState: true });
      } else if (type !== "none") {
        return false;
      }

      this.floatingSurface = { type };
      return true;
    }

    loadUnreadByConversation() {
      try {
        const parsed = JSON.parse(
          localStorage.getItem("signal_unread_by_conversation") || "{}",
        );
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return {};
        }

        return Object.fromEntries(
          Object.entries(parsed)
            .map(([key, value]) => [key, Math.max(0, parseInt(value, 10) || 0)])
            .filter(([, value]) => value > 0),
        );
      } catch (error) {
        localStorage.removeItem("signal_unread_by_conversation");
        return {};
      }
    }

    totalUnreadCount() {
      return Object.values(this.unreadByConversation || {}).reduce(
        (total, count) => total + count,
        0,
      );
    }

    syncUnreadCountFromConversations() {
      this.unreadCount = this.totalUnreadCount();
      localStorage.setItem("signal_unread_count", this.unreadCount.toString());
      localStorage.setItem(
        "signal_unread_by_conversation",
        JSON.stringify(this.unreadByConversation || {}),
      );
      this.launcherIframe?.contentWindow?.postMessage(
        {
          type: "signal:launcher:updateBadge",
          count: this.unreadCount,
        },
        "*",
      );
    }

    clearUnreadForConversation(conversationId) {
      const key = conversationId == null ? "__global__" : String(conversationId);
      delete this.unreadByConversation[key];
      this.syncUnreadCountFromConversations();
    }

    replaceUnreadByConversation(unreadByConversation) {
      const source =
        unreadByConversation && typeof unreadByConversation === "object"
          ? unreadByConversation
          : {};
      this.unreadByConversation = Object.fromEntries(
        Object.entries(source)
          .map(([key, value]) => [String(key), Math.max(0, parseInt(value, 10) || 0)])
          .filter(([, value]) => value > 0),
      );
      this.syncUnreadCountFromConversations();
    }

    isOutboundManagedAgentMessage(message) {
      const metadata = message?.metadata || {};
      if (metadata.outbound_post === true) return true;

      const outboundId = metadata.outbound_message_id;
      return (
        outboundId != null &&
        this.currentOutboundMessage?.id != null &&
        String(outboundId) === String(this.currentOutboundMessage.id)
      );
    }

    handleMessengerAgentMessage(message, options = {}) {
      if (this.isOutboundManagedAgentMessage(message)) {
        this.hideMessagePreview({ stopTitleFlash: true });
        if (this.floatingSurface?.type === "message_preview") {
          this.floatingSurface = { type: "none" };
        }
        return;
      }

      if (options.playSound !== false) {
        this.playNotificationSound();
      }

      if (!this.isOpen) {
        this.showMessagePreview(message);
        this.incrementUnread(message?.conversation_id);
      }

      // Notify external listeners (e.g., React Native app)
      window.Signal._newMessageListeners.forEach(function(cb) {
        try { cb(); } catch(e) {}
      });
    }

    startTitleFlash(agentName) {
      if (this.isOpen) return;

      if (!this.originalTitle) {
        this.originalTitle = document.title;
      }

      if (this.titleFlashInterval) {
        clearInterval(this.titleFlashInterval);
      }

      this.titleFlashState = true;
      document.title = `${agentName} diz...`;

      this.titleFlashInterval = setInterval(() => {
        this.titleFlashState = !this.titleFlashState;
        document.title = this.titleFlashState
          ? `${agentName} diz...`
          : this.originalTitle;
      }, 3000);
    }

    stopTitleFlash() {
      if (this.titleFlashInterval) {
        clearInterval(this.titleFlashInterval);
        this.titleFlashInterval = null;
      }

      if (this.originalTitle) {
        document.title = this.originalTitle;
        this.originalTitle = null;
      }

      this.titleFlashState = false;
    }

    // Sends a postMessage to the messenger iframe after a delay to ensure it's ready
    postToMessengerDelayed(message, delay = 500) {
      setTimeout(() => {
        this.messengerIframe?.contentWindow?.postMessage(message, "*");
      }, delay);
    }

    // Sends a postMessage to the messenger, queuing it if the messenger isn't ready yet
    postToMessengerWhenReady(message) {
      if (this.messengerReady) {
        this.messengerIframe?.contentWindow?.postMessage(message, "*");
      } else {
        this.pendingMessengerMessages.push(message);
      }
    }

    flushPendingMessengerMessages() {
      const messages = this.pendingMessengerMessages.splice(0);
      for (const message of messages) {
        this.messengerIframe?.contentWindow?.postMessage(message, "*");
      }
    }

    openConversationInMessenger(conversationId, options = {}) {
      if (!conversationId) return;
      this.postToMessengerWhenReady({
        type: "signal:messenger:openConversation",
        conversationId,
        focusComposer: options.focusComposer === true,
      });
    }

    openFromPreview() {
      const conversationId = this.currentMessagePreview?.conversation_id;
      this.clearUnreadForConversation(conversationId);
      this.dismissMessagePreview();
      this.open({ preserveUnreadCount: true });
      this.openConversationInMessenger(conversationId);
    }

    async fetchOutboundMessages() {
      try {
        const response = await fetch(
          `${this.config.apiUrl}/api/v1/widget/outbound_messages`,
          { headers: this.widgetHeaders() },
        );
        if (response.ok) {
          const data = await response.json();
          const messages = Array.isArray(data.messages) ? data.messages : [];
          // Queue everything pending; messages are shown one at a time and
          // the next one appears as soon as the current one is dismissed
          this.outboundQueue = messages.filter(
            (m) => !this.dismissedOutboundIds.includes(m.id),
          );
          this.showNextOutbound();
        }
      } catch (error) {
        console.error("Signal: Failed to fetch outbound messages", error);
      }
    }

    showNextOutbound() {
      if (this.isOpen || this.currentOutboundMessage) return;

      while (this.outboundQueue.length > 0) {
        const next = this.outboundQueue.shift();
        if (!this.dismissedOutboundIds.includes(next.id)) {
          this.showOutboundMessage(next);
          return;
        }
      }
    }

    showOutboundMessage(message) {
      if (this.isOpen || !message) return;

      this.currentOutboundMessage = message;
      this.markOutboundSeen(message.id);

      if (message.message_type === "chat") {
        this.showChatOutbound(message);
      } else if (message.message_type === "post" && message.post_format === "large") {
        this.showLargePostOutbound(message);
      } else {
        // Small post or any other type
        this.showSmallPostOutbound(message);
      }
    }

    showChatOutbound(message) {
      if (message.delivery_style === "badge") {
        this.incrementUnread(message.conversation_id);
      } else if (message.delivery_style === "full") {
        // Auto-opening the messenger counts as "seen", never "dismissed" —
        // dismissing here would skew stats and lose the message if open() fails
        const conversationId = message.conversation_id;
        this.clearOutboundUI();
        this.open();
        this.openConversationInMessenger(conversationId);
      } else {
        this.outboundExpanded = false;
        this.renderSnippetOutbound(message);
      }
    }

    showSmallPostOutbound(message) {
      if (message.delivery_style === "badge") {
        this.incrementUnread(message.conversation_id);
      } else if (message.delivery_style === "full") {
        this.outboundExpanded = false;
        this.renderFullOutbound(message, { smallPostFull: true });
      } else {
        this.outboundExpanded = false;
        this.renderSnippetOutbound(message);
      }
    }

    showLargePostOutbound(message) {
      if (message.delivery_style === "badge") {
        this.incrementUnread(message.conversation_id);
      } else if (message.delivery_style === "full") {
        this.renderLargePostModal(message);
      } else {
        this.outboundExpanded = false;
        this.renderSnippetOutbound(message);
      }
    }

    incrementUnread(conversationId) {
      const key = conversationId == null ? "__global__" : String(conversationId);
      this.unreadByConversation[key] = (this.unreadByConversation[key] || 0) + 1;
      this.syncUnreadCountFromConversations();
    }

    renderSnippetOutbound(message) {
      this.setFloatingSurface("outbound_snippet");

      const authorName = message.author_name || "Team";
      const avatarHtml = this.buildAvatarHtml(authorName, message.author_avatar_url);
      const snippetImage = this.extractFirstImage(message.body);
      const snippetText = this.stripHtml(message.body) || message.title || "";

      if (snippetImage) {
        this.outboundContainer.innerHTML = `
          <div class="signal-outbound-card" style="
            position: relative;
            width: 340px;
            background: white;
            border-radius: 16px;
            box-shadow: 0 4px 24px rgba(0,0,0,0.12);
            cursor: pointer;
            animation: signal-slide-up 0.3s ease-out;
            padding: 14px;
            box-sizing: border-box;
          " onclick="window.Signal.instance.expandOutbound()">
            ${this.buildOutboundDismissButton("event.stopPropagation(); window.Signal.instance.dismissOutbound()")}
            <div style="display: flex; align-items: center; gap: 12px; min-width: 0;">
              <div style="flex-shrink: 0;">${avatarHtml}</div>
              <div style="flex: 1; min-width: 0; padding-right: 4px;">
                <p style="margin: 0; font-size: 16px; color: #111; line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${this.escapeHtml(snippetText)}</p>
                <p style="margin: 4px 0 0 0; font-size: 14px; color: #6b7280; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${this.escapeHtml(authorName)} · Agora</p>
              </div>
              <img class="signal-outbound-thumbnail" src="${this.escapeHtml(snippetImage.src)}" alt="${this.escapeHtml(snippetImage.alt)}" style="
                width: 56px;
                height: 56px;
                border-radius: 10px;
                object-fit: cover;
                flex-shrink: 0;
                background: #f3f4f6;
              ">
            </div>
          </div>
        `;
        this.outboundContainer.style.display = "block";
        return;
      }

      this.outboundContainer.innerHTML = `
        <div class="signal-outbound-card" style="
          position: relative;
          width: 320px;
          background: white;
          border-radius: 16px;
          box-shadow: 0 4px 24px rgba(0,0,0,0.12);
          cursor: pointer;
          animation: signal-slide-up 0.3s ease-out;
          padding: 16px;
        " onclick="window.Signal.instance.expandOutbound()">
          ${this.buildOutboundDismissButton("event.stopPropagation(); window.Signal.instance.dismissOutbound()")}
          <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 12px;">
            ${avatarHtml}
            <span style="font-size: 14px; color: #6b7280; font-weight: 500;">${this.escapeHtml(authorName)}</span>
          </div>
          <p style="margin: 0; font-size: 15px; color: #111; line-height: 1.5; white-space: pre-line;">${this.escapeHtml(this.stripHtml(message.body))}</p>
        </div>
      `;
      this.outboundContainer.style.display = "block";
    }

    buildReplySection(message, options = {}) {
      const replyType = message.reply_type || (message.message_type === "chat" ? "text" : "none");
      const isPost = message.message_type === "post" || message.post_format === "small" || message.post_format === "large";

      if (replyType === "text") {
        if (isPost) {
          if (options.largePostFooter || options.smallPostFooter) {
            return `
              <button id="signal-outbound-reply" type="button" onclick="window.Signal.instance.openOutboundReplyChat()" style="
                width: 100%;
                border: none;
                border-top: 1px solid #E5E7EB;
                background: white;
                color: #6b7280;
                cursor: text;
                font-family: inherit;
                font-size: ${options.smallPostFooter ? "14px" : "16px"};
                line-height: 1.4;
                padding: ${options.smallPostFooter ? "20px 24px" : "18px 28px"};
                text-align: left;
              ">Escreva uma resposta</button>
            `;
          }

          return `
            <button id="signal-outbound-reply" type="button" onclick="window.Signal.instance.openOutboundReplyChat()" style="
              width: 100%;
              margin-top: 16px;
              border: 1px solid #E5E7EB;
              border-radius: 12px;
              background: white;
              color: #6b7280;
              cursor: text;
              font-family: inherit;
              font-size: 14px;
              line-height: 1.4;
              padding: 12px 14px;
              text-align: left;
            ">Escreva uma resposta</button>
          `;
        }

        return `
          <div style="margin-top: 16px; display: flex; gap: 8px;">
            <textarea id="signal-outbound-reply" placeholder="Digite uma mensagem..." style="
              flex: 1;
              padding: 10px 12px;
              border: 1px solid #E5E7EB;
              border-radius: 12px;
              font-size: 14px;
              resize: none;
              font-family: inherit;
              outline: none;
            " rows="2"></textarea>
            <button onclick="window.Signal.instance.replyToOutbound()" style="
              align-self: flex-end;
              padding: 10px;
              background: ${this.config.brandColor};
              color: white;
              border: none;
              border-radius: 12px;
              cursor: pointer;
            ">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>
            </button>
          </div>
        `;
      }

      if (replyType === "reactions") {
        return this.buildReactionBar(message);
      }

      return "";
    }

    buildReactionBar(message) {
      // The message carries its own emoji list (configured per outbound
      // message); fall back to the historical defaults for older payloads
      // (keep in sync with OutboundMessage::DEFAULT_REACTION_EMOJIS)
      const emojis =
        Array.isArray(message.reaction_emojis) && message.reaction_emojis.length > 0
          ? message.reaction_emojis
          : ["\uD83D\uDC4D", "\uD83D\uDC4E", "\u2764\uFE0F", "\uD83C\uDF89", "\uD83D\uDE22"];
      const currentReaction = message.reaction;
      // Intercom parity: once the user reacts, only the chosen emoji stays
      // visible; tapping it again removes the reaction and restores the bar.
      // The current reaction may no longer be in the message's list if the
      // list was edited after the user reacted.
      const visibleEmojis = currentReaction ? [currentReaction] : emojis;
      const buttons = visibleEmojis
        .map(
          (emoji) =>
            // encodeURIComponent keeps the emoji intact inside the inline
            // onclick HTML attribute
            `<button class="signal-reaction-btn ${currentReaction === emoji ? "selected" : ""}"
              onclick="window.Signal.instance.reactToOutbound(decodeURIComponent('${encodeURIComponent(emoji)}'))">${emoji}</button>`,
        )
        .join("");

      return `<div class="signal-outbound-reactions">${buttons}</div>`;
    }

    updateOutboundReactionBar(root) {
      const reactionBar = root?.querySelector(".signal-outbound-reactions");
      if (!reactionBar || !this.currentOutboundMessage) return false;

      reactionBar.outerHTML = this.buildReactionBar(this.currentOutboundMessage);
      return true;
    }

    async reactToOutbound(emoji) {
      if (!this.currentOutboundMessage) return;
      if (this._outboundReactionPending) return;

      this._outboundReactionPending = true;
      try {
        const response = await fetch(
          `${this.config.apiUrl}/api/v1/widget/outbound_messages/${this.currentOutboundMessage.id}/react`,
          {
            method: "POST",
            headers: this.widgetHeaders(true),
            body: JSON.stringify({ reaction: emoji }),
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        // The backend toggles: tapping the current emoji removes the reaction
        // and returns { reaction: null }. Sync local state from the response.
        let reaction = emoji;
        try {
          const data = await response.json();
          if (data && "reaction" in data) reaction = data.reaction;
        } catch (parseError) {
          // Tolerate empty bodies (e.g. cached old backend); keep the tap
        }
        this.currentOutboundMessage.reaction = reaction;
        if (this.outboundExpanded) {
          if (!this.updateOutboundReactionBar(this.outboundContainer)) {
            this.renderFullOutbound(this.currentOutboundMessage);
          }
        }
        // Also update large post modal if visible. Patch only the reaction bar
        // so the modal stays open and keeps its scroll position.
        if (this.largePostOverlay?.style.display === "flex") {
          if (!this.updateOutboundReactionBar(this.largePostOverlay)) {
            this.renderLargePostModal(this.currentOutboundMessage);
          }
        }
      } catch (error) {
        // Leave the previous selection rendered; nothing changed server-side
        console.error("Signal: Failed to react to outbound message", error);
      } finally {
        this._outboundReactionPending = false;
      }
    }

    renderFullOutbound(message, options = {}) {
      const isPreview = options.preview === true;
      const isSmallPostFull = options.smallPostFull === true ||
        (
          message.message_type === "post" &&
          message.post_format === "small" &&
          message.delivery_style === "full" &&
          !this.outboundExpanded
        );
      if (!isPreview) {
        this.setFloatingSurface(isSmallPostFull ? "outbound_full_small_post" : "outbound_full_card");
      }
      const authorName = message.author_name || "Team";
      const avatarHtml = this.buildAvatarHtml(authorName, message.author_avatar_url, isSmallPostFull ? 46 : 40);
      const shouldConstrainBody =
        isSmallPostFull &&
        message.message_type === "post" &&
        message.post_format === "small" &&
        message.delivery_style === "full";
      const bodyOverflowStyle = shouldConstrainBody
        ? "max-height: min(52vh, 430px); overflow-y: auto; padding: 0 4px 28px 0;"
        : "";
      const bodyHtml = `<div class="signal-outbound-body" style="margin: 0; font-size: 15px; color: #1f2937; line-height: 1.58; ${bodyOverflowStyle}">${this.resolveBodyUrls(message.body)}</div>`;
      const constrainedBodyHtml = shouldConstrainBody
        ? `<div style="position: relative;">
            ${bodyHtml}
            <div class="signal-outbound-scroll-fade" style="
              position: absolute;
              left: 0;
              right: 0;
              bottom: 0;
              height: 44px;
              pointer-events: none;
              background: linear-gradient(to bottom, rgba(255,255,255,0), #fff 82%);
            "></div>
          </div>`
        : bodyHtml;

      const titleHtml = message.title
        ? `<h3 style="margin: 0 0 8px 0; font-size: 18px; font-weight: 700; color: #111;">${this.escapeHtml(message.title)}</h3>`
        : "";

      const ctaHtml = isPreview ? "" : this.buildCtaButton(message);

      const replyHtml = isPreview ? "" : this.buildReplySection(message, { smallPostFooter: isSmallPostFull });
      const cardClickAttrs = isPreview
        ? ` onclick="window.Signal.instance.expandOutbound()" role="button" tabindex="0" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); window.Signal.instance.expandOutbound(); }"`
        : "";
      const cardCursorStyle = isPreview ? "cursor: pointer;" : "";
      const cardClass = isSmallPostFull ? "signal-outbound-card signal-small-post-full" : "signal-outbound-card";
      const cardWidth = isSmallPostFull ? "min(684px, calc(100vw - 44px))" : "320px";
      const cardRadius = isSmallPostFull ? "12px" : "16px";
      const cardShadow = isSmallPostFull ? "0 18px 50px rgba(15,23,42,0.22)" : "0 4px 24px rgba(0,0,0,0.12)";
      const contentPadding = isSmallPostFull ? "24px 24px 20px 24px" : "16px";
      const headerMargin = isSmallPostFull ? "0 0 22px 0" : "0 0 12px 0";
      const authorStyle = isSmallPostFull
        ? "font-size: 14px; color: #6b7280; font-weight: 400;"
        : "font-size: 14px; color: #6b7280; font-weight: 500;";

      this.outboundContainer.innerHTML = `
        <div class="${cardClass}" ${cardClickAttrs} style="
          width: ${cardWidth};
          background: white;
          border-radius: ${cardRadius};
          box-shadow: ${cardShadow};
          animation: signal-slide-up 0.3s ease-out;
          position: relative;
          overflow: hidden;
          ${cardCursorStyle}
        ">
          ${this.buildOutboundDismissButton("event.stopPropagation(); window.Signal.instance.dismissOutbound()")}
          <div style="padding: ${contentPadding};">
            <div style="display: flex; align-items: center; gap: 16px; margin: ${headerMargin};">
              ${avatarHtml}
              <span style="${authorStyle}">${this.escapeHtml(authorName)}</span>
            </div>
            ${titleHtml}
            ${constrainedBodyHtml}
            ${ctaHtml}
          </div>
          ${replyHtml}
        </div>
      `;
      this.trackOutboundBodyLinkClicks(this.outboundContainer);
      this.outboundContainer.style.display = "block";
    }

    renderLargePostModal(message) {
      this.setFloatingSurface("outbound_large_modal");

      const authorName = message.author_name || "Team";
      const avatarHtml = this.buildAvatarHtml(authorName, message.author_avatar_url, 32);

      const ctaHtml = this.buildCtaButton(message, true);

      const replyHtml = this.buildReplySection(message, { largePostFooter: true });

      this.largePostOverlay.innerHTML = `
        <div class="signal-large-post-modal" style="
          width: 90%;
          max-width: 800px;
          max-height: calc(100vh - 80px);
          background: white;
          border-radius: 12px;
          box-shadow: 0 25px 50px -12px rgba(0,0,0,0.25);
          overflow: hidden;
          display: flex;
          flex-direction: column;
          animation: signal-modal-up 0.3s ease-out;
        ">
          <!-- Header -->
          <div style="
            display: flex;
            align-items: center;
            padding: 16px 20px;
            flex-shrink: 0;
          ">
            <div style="display: flex; align-items: center; gap: 10px; flex: 1;">
              ${avatarHtml}
              <span style="font-size: 14px; color: #6b7280;">${this.escapeHtml(authorName)}</span>
            </div>
            <button class="signal-close-btn" onclick="window.Signal.instance.dismissLargePost()" style="
              width: 32px;
              height: 32px;
              border: none;
              background: none;
              border-radius: 8px;
              cursor: pointer;
              color: #6b7280;
              font-size: 20px;
              display: flex;
              align-items: center;
              justify-content: center;
              transition: background 0.15s;
            ">&times;</button>
          </div>

          <!-- Body (scrollable) -->
          <div style="
            flex: 1;
            overflow-y: auto;
            padding: 24px 28px;
          ">
            ${message.title ? `<h2 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 700; color: #111; text-align: center;">${this.escapeHtml(message.title)}</h2>` : ""}

            <div class="signal-large-post-body" style="font-size: 15px; color: #374151; line-height: 1.6;">
              ${this.resolveBodyUrls(message.body)}
            </div>

            ${ctaHtml}
          </div>
          ${replyHtml}
        </div>
      `;
      this.trackOutboundBodyLinkClicks(this.largePostOverlay);
      this.largePostShownAt = Date.now();
      this.largePostOverlay.style.display = "flex";
    }

    dismissLargePostFromBackdrop() {
      if (Date.now() - this.largePostShownAt < LARGE_POST_BACKDROP_DISMISS_DELAY_MS) {
        return;
      }
      this.dismissLargePost();
    }

    dismissLargePost() {
      this.dismissOutbound();
    }


    expandOutbound() {
      if (!this.currentOutboundMessage) return;

      const message = this.currentOutboundMessage;
      this.markOutboundSeen(message.id);

      if (message.message_type === "chat") {
        // Opening the conversation is a click-through, not a dismissal
        this.postOutboundAction(message.id, "clicked");
        const conversationId = message.conversation_id;
        this.open();
        this.openConversationInMessenger(conversationId);
      } else if (message.message_type === "post" && message.post_format === "large") {
        // Large post: open fullscreen modal
        this.renderLargePostModal(message);
      } else {
        // Small post or fallback: expand to full card
        if (message.message_type === "post" && message.post_format === "small") {
          this.postOutboundAction(message.id, "clicked");
        }
        this.outboundExpanded = true;
        this.renderFullOutbound(message);
      }
    }

    dismissOutbound() {
      if (this.currentOutboundMessage) {
        this.dismissedOutboundIds.push(this.currentOutboundMessage.id);
        localStorage.setItem(
          "signal_dismissed_outbound",
          JSON.stringify(this.dismissedOutboundIds),
        );
        this.markOutboundDismissed(this.currentOutboundMessage.id);
      }
      this.clearOutboundUI();
      // Show the next queued message once the exit animation settles
      setTimeout(() => this.showNextOutbound(), 400);
    }

    // Tears down all outbound UI (card and large post modal) and resets local
    // state WITHOUT marking anything dismissed on the backend
    clearOutboundUI() {
      this.hideOutboundUI({ resetState: true });
      if (this.isOutboundSurface(this.floatingSurface?.type)) {
        this.floatingSurface = { type: "none" };
      }
    }

    hideOutboundCard() {
      if (this.outboundContainer) {
        this.outboundContainer.innerHTML = "";
        this.outboundContainer.style.display = "none";
      }
    }

    hideLargePostOverlay() {
      if (this.largePostOverlay) {
        this.largePostOverlay.innerHTML = "";
        this.largePostOverlay.style.display = "none";
      }
      this.largePostShownAt = 0;
    }

    hideOutboundUI(options = {}) {
      this.hideOutboundCard();
      this.hideLargePostOverlay();
      if (options.resetState !== false) {
        this.currentOutboundMessage = null;
        this.outboundExpanded = false;
      }
    }

    async postOutboundAction(id, action) {
      try {
        await fetch(
          `${this.config.apiUrl}/api/v1/widget/outbound_messages/${id}/${action}`,
          { method: "POST", headers: this.widgetHeaders() },
        );
      } catch (error) {
        // Silent fail
      }
    }

    markOutboundSeen(id) {
      this.postOutboundAction(id, "seen");
    }

    markOutboundDismissed(id) {
      this.postOutboundAction(id, "dismiss");
    }

    clickOutboundButton() {
      if (this.currentOutboundMessage) {
        this.postOutboundAction(this.currentOutboundMessage.id, "clicked");
      }
    }

    openOutboundReplyChat() {
      if (!this.currentOutboundMessage) return;

      const message = this.currentOutboundMessage;
      const conversationId = message.conversation_id;
      this.postOutboundAction(message.id, "clicked");
      this.clearOutboundUI();
      this.open();
      if (conversationId) {
        this.openConversationInMessenger(conversationId, { focusComposer: true });
      }
    }

    trackOutboundBodyLinkClicks(root) {
      if (!root) return;
      root
        .querySelectorAll(".signal-outbound-body a, .signal-large-post-body a")
        .forEach((link) => {
          link.addEventListener("click", () => this.clickOutboundButton());
        });
    }

    async replyToOutbound() {
      const textarea = document.getElementById("signal-outbound-reply");
      if (!textarea || !textarea.value.trim() || !this.currentOutboundMessage)
        return;
      if (this._outboundReplyPending) return;

      this._outboundReplyPending = true;
      textarea.disabled = true;
      try {
        const response = await fetch(
          `${this.config.apiUrl}/api/v1/widget/outbound_messages/${this.currentOutboundMessage.id}/reply`,
          {
            method: "POST",
            headers: this.widgetHeaders(true),
            body: JSON.stringify({ body: textarea.value.trim() }),
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        // The backend already marked the delivery replied; clear the card
        // locally (replying is not a dismissal) and open the conversation
        let conversationId = this.currentOutboundMessage.conversation_id;
        try {
          const data = await response.json();
          conversationId = data?.conversation?.id || conversationId;
        } catch (parseError) {
          // Fall back to the delivery's conversation_id
        }
        this.clearOutboundUI();
        this.open();
        if (conversationId) {
          this.openConversationInMessenger(conversationId);
        }
      } catch (error) {
        // Keep the user's text so nothing is lost, and surface the failure
        console.error("Signal: Failed to reply to outbound message", error);
        textarea.disabled = false;
        this.showOutboundReplyError();
      } finally {
        this._outboundReplyPending = false;
      }
    }

    showOutboundReplyError() {
      const textarea = document.getElementById("signal-outbound-reply");
      if (!textarea) return;

      let error = document.getElementById("signal-outbound-reply-error");
      if (!error) {
        error = document.createElement("div");
        error.id = "signal-outbound-reply-error";
        error.style.cssText =
          "margin-top: 8px; font-size: 13px; color: #dc2626;";
        textarea.parentElement.insertAdjacentElement("afterend", error);
      }
      error.textContent =
        "Não foi possível enviar sua resposta. Tente novamente.";
    }

    buildCtaButton(message, large = false) {
      if (!message.button_text || !message.button_url) return "";
      const padding = large ? "12px 24px" : "10px 20px";
      const fontSize = large ? "15px" : "14px";
      const margin = large ? "24px 0" : "16px 0 0 0";
      const textAlign = large ? "text-align: center;" : "";
      return `<div style="${textAlign} margin: ${margin};">
        <a href="${this.escapeHtml(message.button_url)}" target="_blank" rel="noopener noreferrer"
          onclick="window.Signal.instance.clickOutboundButton()"
          style="display: inline-block; padding: ${padding}; background: #111827; color: white; border-radius: 8px; text-decoration: none; font-size: ${fontSize}; font-weight: 600;">
          ${this.escapeHtml(message.button_text)}
        </a>
      </div>`;
    }

    buildOutboundDismissButton(onclickExpr) {
      return `<button class="signal-dismiss-btn" onclick="${onclickExpr}" style="
        position: absolute;
        top: 12px;
        right: 12px;
        width: 24px;
        height: 24px;
        border: none;
        background: #f3f4f6;
        border-radius: 50%;
        cursor: pointer;
        color: #6b7280;
        font-size: 16px;
        line-height: 1;
        padding: 0;
      ">&times;</button>`;
    }

    buildAvatarHtml(name, avatarUrl, size = 40, useBrandColor = true) {
      const initial = (name || "S").charAt(0).toUpperCase();
      if (avatarUrl) {
        return `<img src="${this.escapeHtml(this.resolveUrl(avatarUrl))}" alt="${this.escapeHtml(name)}" style="width: ${size}px; height: ${size}px; border-radius: 50%; object-fit: cover;">`;
      }
      if (useBrandColor) {
        return `<div style="width: ${size}px; height: ${size}px; border-radius: 50%; background: ${this.config.brandColor}; display: flex; align-items: center; justify-content: center; color: white; font-weight: 600; font-size: ${Math.round(size * 0.4)}px;">${initial}</div>`;
      }
      return `<span style="font-size: ${Math.round(size * 0.4)}px; font-weight: 600; color: #6B7280;">${initial}</span>`;
    }

    widgetHeaders(withJson = false) {
      const headers = {
        "X-Widget-App-Id": this.config.appId,
        "X-Widget-Session-Token": this.sessionToken,
      };
      if (withJson) headers["Content-Type"] = "application/json";
      return headers;
    }

    escapeHtml(text) {
      if (typeof text !== "string") return "";
      return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
    }

    stripHtml(html) {
      const div = document.createElement("div");
      div.innerHTML = html;
      div.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
      div
        .querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, li, blockquote, tr")
        .forEach((node) => node.appendChild(document.createTextNode("\n")));
      div
        .querySelectorAll("ul, ol")
        .forEach((node) => node.appendChild(document.createTextNode("\n")));

      return (div.textContent || div.innerText || "")
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }

    extractFirstImage(html) {
      if (typeof html !== "string" || !html) return null;

      const div = document.createElement("div");
      div.innerHTML = html;
      const img = div.querySelector("img[src]");
      if (!img) return null;

      const src = this.resolveUrl(img.getAttribute("src"));
      if (!src) return null;

      return {
        src,
        alt: img.getAttribute("alt") || "",
      };
    }

    // Resolve a single relative path to an absolute URL using the configured API origin
    resolveUrl(url) {
      if (typeof url !== "string" || !url) return url;
      return url.startsWith("/") ? this.config.apiUrl + url : url;
    }

    // Convert relative src attributes (e.g. /rails/active_storage/...) to absolute URLs
    resolveBodyUrls(html) {
      if (typeof html !== "string") return "";
      return html.replace(/(src=["'])\/(?!\/)/g, `$1${this.config.apiUrl}/`);
    }

    setupMessageListener() {
      window.addEventListener("message", (event) => {
        const { type } = event.data;

        switch (type) {
          // Launcher messages
          case "signal:launcher:requestInit":
            this.launcherIframe?.contentWindow?.postMessage(
              {
                type: "signal:launcher:init",
                config: {
                  brandColor: this.config.brandColor,
                  unreadCount: this.unreadCount,
                },
              },
              "*",
            );
            break;

          case "signal:launcher:ready":
            this.updateLauncherState();
            break;

          case "signal:launcher:click":
            this.isOpen ? this.close() : this.open();
            break;

          // Messenger messages
          case "signal:messenger:requestInit":
            this.messengerIframe?.contentWindow?.postMessage(
              {
                type: "signal:messenger:init",
                config: {
                  appId: this.config.appId,
                  sessionToken: this.sessionToken,
                  apiUrl: this.config.apiUrl,
                  brandColor: this.config.brandColor,
                  welcomeText: this.config.welcomeText,
                  embedded: this.config.embedded,
                  userData: this.config.userData,
                  currentPageUrl: window.location.href,
                },
              },
              "*",
            );
            break;

          case "signal:messenger:ready":
            this.messengerReady = true;
            this.flushPendingMessengerMessages();
            // Messenger is ready with content loaded - now show it
            if (this.messengerIframe && this.isOpen) {
              this.messengerIframe.style.display = "block";
            }
            break;

          case "signal:messenger:close":
            if (!this.config.embedded) this.close();
            break;

          case "signal:messenger:openImage":
            this.openLightbox(event.data.url);
            break;

          case "signal:messenger:openVideo":
            this.openVideoLightbox(event.data.url);
            break;

          case "signal:messenger:unreadCountChanged":
            this.setUnreadCount(event.data.count);
            break;

          case "signal:messenger:notificationSound":
            this.playNotificationSound();
            break;

          case "signal:messenger:agentMessageReceived":
            this.handleMessengerAgentMessage(event.data.message);
            break;

          case "signal:messenger:conversationRead":
            this.clearUnreadForConversation(event.data.conversationId);
            break;

          case "signal:messenger:unreadSnapshot":
            this.replaceUnreadByConversation(event.data.unreadByConversation);
            break;

          case "signal:messenger:newAgentMessage":
            this.handleMessengerAgentMessage(event.data.message, { playSound: false });
            break;

          case "signal:widget:showLargePost":
            if (event.data.postData) {
              this.renderLargePostModal(event.data.postData);
            }
            break;
        }
      });
    }

    updateLauncherState() {
      this.launcherIframe?.contentWindow?.postMessage(
        {
          type: "signal:launcher:setOpen",
          isOpen: this.isOpen,
        },
        "*",
      );
      this.launcherIframe?.contentWindow?.postMessage(
        {
          type: "signal:launcher:updateBadge",
          count: this.unreadCount,
        },
        "*",
      );
    }

    setUnreadCount(count) {
      this.unreadCount = count;
      localStorage.setItem("signal_unread_count", count.toString());
      if (count === 0) {
        this.unreadByConversation = {};
        localStorage.removeItem("signal_unread_by_conversation");
      }
      this.launcherIframe?.contentWindow?.postMessage(
        {
          type: "signal:launcher:updateBadge",
          count,
        },
        "*",
      );
    }

    open(options) {
      const text = typeof options === 'string' ? options : options?.text || null;

      this.createMessengerIframe();
      this.messengerIframe.style.display = "block";

      this.isOpen = true;
      if (!this.config.embedded) {
        localStorage.setItem("signal_widget_open", "true");
      }
      this.postToMessengerWhenReady({ type: "signal:messenger:open" });
      this.updateLauncherState();
      this.trackEvent("widget_opened");

      this.setFloatingSurface("messenger");

      if (text) {
        this.postToMessengerWhenReady({
          type: "signal:messenger:startNewChat",
          text,
        });
      }
    }

    close() {
      if (this.config.embedded) return;

      if (this.messengerIframe) {
        this.messengerIframe.contentWindow?.postMessage(
          { type: "signal:messenger:widgetClosed" },
          "*",
        );
        this.messengerIframe.style.display = "none";
      }
      this.isOpen = false;
      localStorage.setItem("signal_widget_open", "false");
      if (this.floatingSurface?.type === "messenger") {
        this.floatingSurface = { type: "none" };
      }
      this.updateLauncherState();
      this.trackEvent("widget_closed");
      // Surface any outbound message that was queued while the messenger was open
      this.showNextOutbound();
    }

    async identify(userData = null, { attempt = 0 } = {}) {
      if (userData) {
        Object.assign(this.config.userData, userData);
      }

      this.clearIdentifyRetryTimer();

      const payload = {
        user_id: this.config.userData.userId,
        user_hash: this.config.userData.userHash,
        email: this.config.userData.email,
        name: this.config.userData.name,
        phone: this.config.userData.phone,
        signed_up_at: this.config.userData.signed_up_at,
        company: this.config.userData.company,
        custom_data: this.config.userData.custom_data,
      };
      // app_id is part of the hash: switching organizations must re-identify
      // even when the visitor identity payload is identical.
      const payloadHash = hashString(
        JSON.stringify({ app_id: this.config.appId, ...payload }),
      );

      // Skip the network call when the same identity was already sent with
      // the current session token recently — page reloads and SPA route
      // changes would otherwise re-identify on every navigation.
      if (attempt === 0 && this.isIdentifyCached(payloadHash)) {
        this.notifyMessengerIdentity();
        return;
      }

      try {
        const response = await fetch(
          `${this.config.apiUrl}/api/v1/widget/identify`,
          {
            method: "POST",
            headers: this.widgetHeaders(true),
            body: JSON.stringify(payload),
          },
        );

        if (response.ok) {
          const result = await response.json();
          if (result.session_token) {
            this.sessionToken = result.session_token;
            setCookie("signal_session_token", this.sessionToken);
          }

          this.storeIdentifyCache(payloadHash);
          this.notifyMessengerIdentity();
        } else if (response.status === 429 && attempt < IDENTIFY_MAX_RETRIES) {
          const retryAfter = Number(response.headers?.get?.("Retry-After"));
          this.scheduleIdentifyRetry(attempt, retryAfter);
        }
      } catch (error) {
        console.error("Signal: Failed to identify user", error);
      }
    }

    // Notify messenger of identity change with updated session token
    notifyMessengerIdentity() {
      this.messengerIframe?.contentWindow?.postMessage(
        {
          type: "signal:messenger:identify",
          sessionToken: this.sessionToken,
          userData: this.config.userData,
        },
        "*",
      );
    }

    isIdentifyCached(payloadHash) {
      try {
        const cached = JSON.parse(localStorage.getItem(IDENTIFY_CACHE_KEY));
        return (
          !!cached &&
          cached.hash === payloadHash &&
          cached.token === this.sessionToken &&
          Date.now() - cached.at < IDENTIFY_CACHE_TTL_MS
        );
      } catch (error) {
        return false;
      }
    }

    storeIdentifyCache(payloadHash) {
      try {
        localStorage.setItem(
          IDENTIFY_CACHE_KEY,
          JSON.stringify({
            hash: payloadHash,
            token: this.sessionToken,
            at: Date.now(),
          }),
        );
      } catch (error) {
        // Storage unavailable (private mode/quota) — identify runs every load
      }
    }

    clearIdentifyRetryTimer() {
      clearTimeout(this.identifyRetryTimer);
      this.identifyRetryTimer = null;
    }

    // Honors the server's Retry-After header when present; falls back to
    // exponential backoff otherwise.
    scheduleIdentifyRetry(attempt, retryAfterSeconds = 0) {
      const base =
        retryAfterSeconds > 0
          ? retryAfterSeconds * 1000
          : 2 ** attempt * IDENTIFY_RETRY_BASE_DELAY_MS;
      const delay = base + Math.random() * 5000;
      this.identifyRetryTimer = setTimeout(() => {
        this.identifyRetryTimer = null;
        this.identify(null, { attempt: attempt + 1 });
      }, delay);
    }

    shouldResetForConfig(config = {}) {
      const appIdChanged = config.appId && config.appId !== this.config.appId;
      const configIncludesIdentity =
        Object.prototype.hasOwnProperty.call(config, "userId") ||
        Object.prototype.hasOwnProperty.call(config, "email");
      const configRepresentsBoot =
        config.appId ||
        config.apiUrl ||
        Object.prototype.hasOwnProperty.call(config, "embedded");
      if (!appIdChanged && !configIncludesIdentity && !configRepresentsBoot) {
        return false;
      }

      const nextIdentity = SignalWidget.identityValue(
        SignalWidget.userDataFromConfig(config),
      );
      const currentIdentity = SignalWidget.identityValue(this.config.userData);
      return appIdChanged || nextIdentity !== currentIdentity;
    }

    updateConfig(config = {}) {
      this.config.appId = config.appId || this.config.appId;
      this.config.apiUrl = config.apiUrl || this.config.apiUrl;
      this.config.brandColor = config.brandColor || this.config.brandColor;
      this.config.welcomeText = config.welcomeText || this.config.welcomeText;
      if (Object.prototype.hasOwnProperty.call(config, "embedded")) {
        this.config.embedded = config.embedded === true;
      }
      const fullBootConfig =
        config.appId ||
        config.apiUrl ||
        Object.prototype.hasOwnProperty.call(config, "embedded");
      return this.identify(
        SignalWidget.userDataFromConfig(config, fullBootConfig),
      );
    }

    async trackEvent(eventType) {
      try {
        await fetch(`${this.config.apiUrl}/api/v1/widget/events`, {
          method: "POST",
          headers: this.widgetHeaders(true),
          body: JSON.stringify({
            event_type: eventType,
            current_company_id: this.currentCompanyIdFromUrl(),
          }),
        });
      } catch (error) {
        // Silent fail
      }
    }

    async sendEvent(eventName, data = {}) {
      if (!eventName) {
        console.warn("[Signal] sendEvent requires an event name");
        return;
      }

      try {
        await fetch(`${this.config.apiUrl}/api/v1/widget/events`, {
          method: "POST",
          headers: this.widgetHeaders(true),
          body: JSON.stringify({
            event_type: eventName,
            data,
            current_company_id: this.currentCompanyIdFromUrl(),
          }),
        });
      } catch (error) {
        console.error("[Signal] Failed to send event", error);
      }
    }

    // Read the current company id from the configured URL query param. Returns
    // null when disabled or absent, so the backend falls back to matching any of
    // the user's companies.
    currentCompanyIdFromUrl() {
      const param = this.config.companyUrlParam;
      if (!param) return null;
      return new URLSearchParams(window.location.search).get(param) || null;
    }

    async trackPageView() {
      const currentUrl = window.location.href;

      // Skip if URL hasn't changed to avoid duplicate polling cycles
      if (this.lastTrackedUrl === currentUrl) return;
      this.lastTrackedUrl = currentUrl;

      try {
        await fetch(`${this.config.apiUrl}/api/v1/widget/page_view`, {
          method: "POST",
          headers: this.widgetHeaders(true),
          body: JSON.stringify({
            url: currentUrl,
            title: document.title,
            referrer: document.referrer,
            current_company_id: this.currentCompanyIdFromUrl(),
          }),
        });
        // Fetch outbound messages after page view
        this.fetchOutboundMessages();
      } catch (error) {
        // Silent fail
      }
    }

    setupPageViewTracking() {
      this.lastTrackedUrl = null;
      this.trackPageView();

      const debouncedNavigationHandler = debounce(() => {
        this.trackPageView();
        this.updateMessengerPageUrl();
      }, 300);

      const debouncedUrlUpdate = debounce(() => {
        this.updateMessengerPageUrl();
      }, 300);

      const originalPushState = history.pushState;
      const originalReplaceState = history.replaceState;

      history.pushState = (...args) => {
        originalPushState.apply(history, args);
        debouncedNavigationHandler();
      };

      history.replaceState = (...args) => {
        originalReplaceState.apply(history, args);
        debouncedUrlUpdate();
      };

      window.addEventListener("popstate", debouncedNavigationHandler);
    }

    updateMessengerPageUrl() {
      this.messengerIframe?.contentWindow?.postMessage(
        {
          type: "signal:messenger:updatePageUrl",
          pageUrl: window.location.href,
        },
        "*",
      );
    }

    playNotificationSound() {
      try {
        // Use shared AudioContext if available, otherwise create new one
        const ctx =
          this.audioContext ||
          new (window.AudioContext || window.webkitAudioContext)();

        // Resume if suspended (browser autoplay policy)
        if (ctx.state === "suspended") {
          ctx.resume();
        }

        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const gain = ctx.createGain();

        osc1.frequency.value = 800;
        osc2.frequency.value = 600;
        osc1.type = "sine";
        osc2.type = "sine";

        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);

        osc1.connect(gain);
        osc2.connect(gain);
        gain.connect(ctx.destination);

        osc1.start(ctx.currentTime);
        osc2.start(ctx.currentTime);
        osc1.stop(ctx.currentTime + 0.3);
        osc2.stop(ctx.currentTime + 0.3);

        // Store context for reuse if we created a new one
        if (!this.audioContext) {
          this.audioContext = ctx;
        }
      } catch (error) {
        // Silent fail
      }
    }
  }

  // Public API
  window.Signal = {
    _newMessageListeners: [],
    onNewMessage: function(cb) {
      window.Signal._newMessageListeners.push(cb);
    },
    init: (config) => {
      return window.Signal.boot(config);
    },
    // Intercom-style API
    boot: (config = {}) => {
      if (!window.Signal.instance) {
        const initialConfig = { ...(window.SignalConfig || {}), ...config };
        if (!initialConfig.appId) {
          console.warn("[Signal] Widget not initialized. Missing appId.");
          return null;
        }
        window.Signal.instance = new SignalWidget(initialConfig);
        return window.Signal.instance;
      }

      const instance = window.Signal.instance;
      const configWithCurrentRuntime = {
        appId: instance.config.appId,
        apiUrl: instance.config.apiUrl,
        brandColor: instance.config.brandColor,
        welcomeText: instance.config.welcomeText,
        embedded: instance.config.embedded,
        ...config,
      };

      if (window.Signal.instance.shouldResetForConfig(config)) {
        window.Signal.shutdown({ trackClose: false });
        window.Signal.instance = new SignalWidget(configWithCurrentRuntime);
        return window.Signal.instance;
      }

      window.Signal.instance.updateConfig(config);
      return window.Signal.instance;
    },
    update: (config) => window.Signal.boot(config),
    shutdown: (options = {}) => {
      const inst = window.Signal.instance;
      if (!inst) return;

      if (options.trackClose !== false) {
        inst.close();
      }

      // Clear session data
      deleteCookie("signal_session_token");
      const storageKeys = [
        "signal_session_token",
        "signal_widget_open",
        "signal_unread_count",
        "signal_unread_by_conversation",
        "signal_message_preview",
        "signal_dismissed_outbound",
        IDENTIFY_CACHE_KEY,
      ];
      storageKeys.forEach((key) => localStorage.removeItem(key));

      inst.clearIdentifyRetryTimer();

      if (inst._escapeHandler) {
        document.removeEventListener("keydown", inst._escapeHandler);
      }

      // Remove widget elements from DOM
      const elements = [
        inst.launcherIframe,
        inst.messengerIframe,
        inst.lightbox,
        inst.videoLightbox,
        inst.outboundContainer,
        inst.largePostOverlay,
        inst.messagePreviewContainer,
      ];
      elements.forEach((el) => el?.remove());

      window.Signal.instance = null;
    },
    // Original API
    identify: (userData) => window.Signal.boot(userData),
    open: (options) => window.Signal.instance?.open(options),
    close: () => window.Signal.instance?.close(),
    sendEvent: (eventName, data) => window.Signal.instance?.sendEvent(eventName, data),
    available: async () => {
      const instance = window.Signal.instance;
      if (!instance || !instance.config.appId) {
        console.warn('[Signal] Widget not initialized. Call Signal.init() first.');
        return null;
      }
      try {
        const response = await fetch(`${instance.config.apiUrl}/api/v1/widget/availability`, {
          headers: {
            'Content-Type': 'application/json',
            'X-Widget-App-Id': instance.config.appId,
          },
        });
        if (!response.ok) return null;
        return await response.json();
      } catch (error) {
        console.error('[Signal] Failed to check availability', error);
        return null;
      }
    },
  };

  // Auto-init if config is present
  if (window.SignalConfig) {
    window.Signal.init(window.SignalConfig);
  }
})();
