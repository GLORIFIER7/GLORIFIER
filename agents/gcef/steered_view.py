"""Trusted adapter for one exclusive, supervised offline ActiveView.

The owner must invalidate this binding on focus, operator or document changes.
This module exposes no transport and performs no authorization.
"""
from threading import Event, Lock
from weakref import WeakSet

from active_view import InteractionDenied


_BOUND_VIEWS = WeakSet()
_BIND_LOCK = Lock()


class SteeredView:
    """A single owner thread drives the page. stop() may run on any thread."""

    def __init__(self, view):
        # A view has a single lifetime binding, even when its first adapter stopped
        # without dispatch. The weak reference avoids keeping closed pages alive.
        with _BIND_LOCK:
            page = view.page
            if (view.closed or view.actions != 0 or view in _BOUND_VIEWS
                    or not view.owns_page(page)):
                raise InteractionDenied('NEW_VIEW_REQUIRED')
            _BOUND_VIEWS.add(view)
        self._view = view
        self._page = page
        self._stopped = Event()
        self._busy = Lock()
        self._admission = Lock()

    def stop(self):
        # Serialize stop against admission, not against an unresponsive browser.
        with self._admission:
            self._stopped.set()

    def _check(self, expected):
        if (self._stopped.is_set() or self._view.closed or type(expected) is not int
                or not self._view.owns_page(self._page)
                or self._view.actions != expected or not 0 <= expected <= 8):
            raise InteractionDenied('VIEW_UNAVAILABLE')

    def apply(self, revision, step):
        if not self._busy.acquire(blocking=False):
            raise InteractionDenied('VIEW_BUSY')
        admitted = False
        try:
            self._check(revision)
            if revision >= 8 or type(step) is not dict:
                raise InteractionDenied('ACTION_DENIED')
            # Only constant local expressions reach the page. The original
            # website is absent, and no arbitrary note text leaves the page.
            if step == {'action': 'scroll', 'direction': 'top'}:
                action = {'action': 'scroll', 'direction': 'top'}
                verify = 'window.scrollY === 0'
                observed = 'top'
            elif step == {'action': 'scroll', 'direction': 'bottom'}:
                action = {'action': 'scroll', 'direction': 'bottom'}
                verify = ('window.scrollY + window.innerHeight >= '
                          'document.scrollingElement.scrollHeight - 1')
                observed = 'bottom'
            elif step == {'action': 'fill', 'value': 'Needs review'}:
                if self._page.evaluate("document.getElementById('gcef-note').value === ''") is not True:
                    raise InteractionDenied('NOTE_NOT_EMPTY')
                action = {'action': 'fill', 'value': 'Needs review'}
                verify = "document.getElementById('gcef-note').value === 'Needs review'"
                observed = 'marked'
            else:
                raise InteractionDenied('ACTION_DENIED')
            # This is the local action-admission linearization point. Stop does
            # not wait for browser work; an already admitted action may still
            # have effects and needs reconciliation if it was interrupted.
            with self._admission:
                self._check(revision)
            if self._stopped.is_set():
                raise InteractionDenied('VIEW_UNAVAILABLE')
            admitted = True
            self._view.run(action)
            self._check(revision + 1)
            if self._page.evaluate(verify) is not True:
                raise InteractionDenied('UNCONFIRMED')
            self._check(revision + 1)
            return {'revision': revision + 1, 'observed': observed}
        except Exception as error:
            # Every refusal ends the binding. The host gets a fixed reason only,
            # never browser error text. After admission the effect is unknown.
            self.stop()
            if admitted:
                reason = 'UNCONFIRMED'
            elif isinstance(error, InteractionDenied):
                reason = str(error)
            else:
                reason = 'STEERING_REFUSED'
            raise InteractionDenied(reason) from None
        except BaseException:
            # An interrupt or exit can also leave an unknown effect. End the
            # binding, then let it through: it is not a refusal to report.
            self.stop()
            raise
        finally:
            self._busy.release()
