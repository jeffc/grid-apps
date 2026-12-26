/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Modal Manager (Singleton)
 * Manages modal dialog display and animations
 */

class ModalControl {
    #ui;
    #onShow;
    #onHide;
    #showing;
    #guard;
    #tween;
    #initialized = false;

    /**
     * Initialize the modal controller with dependencies
     * @param {Object} config
     * @param {Object} config.ui - UI element references
     * @param {HTMLElement} config.ui.modal - Modal container element
     * @param {Object} config.ui.modals - Object containing all modal elements by name
     * @param {Function} config.onShow - Optional callback when modal is shown
     * @param {Function} config.onHide - Optional callback when modal is hidden
     */
    init({ ui, onShow, onHide }) {
        if (this.#initialized) {
            throw new Error('Modal already initialized');
        }

        this.#ui = ui;
        this.#onShow = onShow;
        this.#onHide = onHide;
        this.#initialized = true;

        return this;
    }

    /**
     * Check if modal is currently visible
     * @returns {boolean}
     */
    visible() {
        return modal.#ui.modal.style.display === 'flex';
    }

    /**
     * Check if a specific modal is currently visible
     * @returns {boolean}
     */
    is(name) {
        return modal.#showing === name;
    }

    /**
     * Register a guard callback checked before hiding the active modal.
     * Returning false keeps the modal open (for async confirmation prompts).
     * @param {Function} fn
     */
    setGuard(fn) {
        modal.#guard = fn;
    }

    /**
     * Cancel any active show/hide tween so callbacks cannot race state changes
     * @private
     */
    #stopTween() {
        if (modal.#tween) {
            modal.#tween.stop();
            modal.#tween = undefined;
        }
    }

    /**
     * Show a specific modal with animation
     * @param {string} which - Name of the modal to show
     */
    show(which) {
        // Clear any guard left by a previously displayed modal
        modal.#guard = undefined;
        modal.#stopTween();
        let mod = modal.#ui.modal,
            style = mod.style,
            visible = modal.visible(),
            info = { pct: 0 };

        // if the dialog needs it, it will re-add it
        document.body.classList.remove('devel');

        // hide all modals before showing another
        Object.keys(modal.#ui.modals).forEach(name => {
            modal.#ui.modals[name].style.display = name === which ? 'flex' : '';
        });

        modal.#showing = which;

        const ondone = () => {
            modal.#onShow?.(which);
        };

        if (visible) {
            // Ensure height/display stay open when cancelling an in-progress hide tween
            style.height = '100%';
            style.display = 'flex';
            return ondone();
        }

        style.height = '0';
        style.display = 'flex';

        modal.#tween = new TWEEN.Tween(info).
            easing(TWEEN.Easing.Quadratic.InOut).
            to({ pct: 100 }, 100).
            onUpdate(() => { style.height = `${info.pct}%` }).
            onComplete(() => {
                modal.#tween = undefined;
                ondone();
            }).
            start();
    }

    /**
     * Hide the modal with animation
     * @param {boolean} [force] - Bypass any active close guard
     */
    hide(force) {
        if (!modal.visible()) {
            return;
        }
        if (!force && modal.#guard && modal.#guard() === false) {
            return;
        }

        modal.#stopTween();
        modal.#guard = undefined;
        modal.#showing = undefined;

        let mod = modal.#ui.modal,
            style = mod.style,
            info = { pct: 100 };

        modal.#tween = new TWEEN.Tween(info).
            easing(TWEEN.Easing.Quadratic.InOut).
            to({ pct: 0 }, 100).
            onUpdate(() => { style.height = `${info.pct}%` }).
            onComplete(() => {
                modal.#tween = undefined;
                style.display = '';
                modal.#onHide?.();
            }).
            start();
    }
}

// Export singleton instance
export const modal = new ModalControl();
