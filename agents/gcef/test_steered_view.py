import unittest
from unittest.mock import MagicMock, call

from active_view import ActiveView, InteractionDenied
from steered_view import SteeredView

TOP = {'action': 'scroll', 'direction': 'top'}
BOTTOM = {'action': 'scroll', 'direction': 'bottom'}
MARK = {'action': 'fill', 'value': 'Needs review'}


class SteeringTests(unittest.TestCase):
    def setUp(self):
        self.view = self.enterContext(ActiveView(MagicMock(), {'title': 'Demo', 'text': 'Evidence'}))
        self.page = self.view.page
        self.adapter = SteeredView(self.view)

    def test_postconditions_and_revision_sequence(self):
        self.page.evaluate.side_effect = [None, True, None, True, True, True]
        for index, (action, expected) in enumerate([(BOTTOM, 'bottom'), (TOP, 'top'), (MARK, 'marked')]):
            self.assertEqual(self.adapter.apply(index, action), {'revision': index+1, 'observed': expected})
        self.assertEqual(self.view.actions, 3)
        self.assertEqual(self.page.evaluate.call_args_list, [
            call('window.scrollTo(0, document.scrollingElement.scrollHeight)'),
            call('window.scrollY + window.innerHeight >= document.scrollingElement.scrollHeight - 1'),
            call('window.scrollTo(0, 0)'),
            call('window.scrollY === 0'),
            call("document.getElementById('gcef-note').value === ''"),
            call("document.getElementById('gcef-note').value === 'Needs review'"),
        ])
        self.page.locator.assert_called_once_with('#gcef-note')
        self.page.locator.return_value.fill.assert_called_once_with('Needs review', timeout=5000)
        with self.assertRaises(InteractionDenied):
            SteeredView(self.view)

    def test_one_lifetime_binding_even_before_the_first_action(self):
        with self.assertRaises(InteractionDenied):
            SteeredView(self.view)
        self.adapter.stop()
        with self.assertRaises(InteractionDenied):
            SteeredView(self.view)
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(0, TOP)
        self.page.evaluate.assert_not_called()

    def test_replaced_page_with_same_document_is_not_the_bound_view(self):
        replacement = MagicMock()
        self.view.page = replacement
        with self.assertRaisesRegex(InteractionDenied, '^VIEW_UNAVAILABLE$'):
            self.adapter.apply(0, TOP)
        self.page.evaluate.assert_not_called()
        replacement.evaluate.assert_not_called()
        replacement.locator.assert_not_called()
        self.assertEqual(self.view.actions, 0)

    def test_unknown_page_is_refused_at_binding(self):
        with ActiveView(MagicMock(), {'title': 'Demo', 'text': 'Evidence'}) as view:
            view.page = MagicMock()
            with self.assertRaisesRegex(InteractionDenied, '^NEW_VIEW_REQUIRED$'):
                SteeredView(view)
            view.page.evaluate.assert_not_called()

    def test_page_replacement_during_preflight_refuses_dispatch(self):
        replacement = MagicMock()
        def replace_page(_):
            self.view.page = replacement
            return True
        self.page.evaluate.side_effect = replace_page
        with self.assertRaisesRegex(InteractionDenied, '^VIEW_UNAVAILABLE$'):
            self.adapter.apply(0, MARK)
        self.page.locator.assert_not_called()
        replacement.locator.assert_not_called()
        self.assertEqual(self.view.actions, 0)

    def test_page_replacement_during_action_requires_reconciliation(self):
        replacement = MagicMock()
        def replace_page(_):
            self.view.page = replacement
        self.page.evaluate.side_effect = replace_page
        replacement.evaluate.return_value = True
        with self.assertRaisesRegex(InteractionDenied, '^UNCONFIRMED$'):
            self.adapter.apply(0, TOP)
        replacement.evaluate.assert_not_called()
        self.assertEqual(self.view.actions, 1)
        with self.assertRaisesRegex(InteractionDenied, '^VIEW_UNAVAILABLE$'):
            self.adapter.apply(1, TOP)

    def test_invalidation_during_final_observation_refuses_result(self):
        def invalidate(_):
            self.adapter.stop()
            return True
        def evaluate(expression):
            if expression == 'window.scrollY === 0':
                return invalidate(expression)
            return None
        self.page.evaluate.side_effect = evaluate
        with self.assertRaisesRegex(InteractionDenied, '^UNCONFIRMED$'):
            self.adapter.apply(0, TOP)
        self.assertEqual(self.view.actions, 1)

    def test_refuse_overwrite(self):
        self.page.evaluate.return_value = False
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(0, MARK)
        self.page.locator.assert_not_called()
        self.assertEqual(self.view.actions, 0)

    def test_reject_invalid_scope_and_stale_frames_before_page_access(self):
        for frame, action in [(1, TOP), (False, MARK), (0, {'action': 'read-note'}),
                              (0, {'action': 'screenshot'}), (0, dict(TOP, selector='#other')),
                              (0, dict(MARK, value='other')), (0, {'action': 'submit'})]:
            with self.subTest(frame=frame, action=action):
                with ActiveView(MagicMock(), {'title': 'Demo', 'text': 'Evidence'}) as isolated:
                    page = isolated.page
                    adapter = SteeredView(isolated)
                    with self.assertRaises(InteractionDenied):
                        adapter.apply(frame, action)
                    page.evaluate.assert_not_called()
                    page.locator.assert_not_called()
                    self.assertEqual(isolated.actions, 0)

    def test_stop_during_preflight_blocks_fill(self):
        def takeover(_):
            self.adapter.stop()
            return True
        self.page.evaluate.side_effect = takeover
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(0, MARK)
        self.page.locator.assert_not_called()
        self.assertEqual(self.view.actions, 0)

    def test_stop_after_scroll_requires_reconciliation(self):
        self.page.evaluate.side_effect = lambda _: self.adapter.stop()
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(0, BOTTOM)
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(1, TOP)
        self.assertEqual(self.view.actions, 1)
        self.assertEqual(self.page.evaluate.call_count, 1)

    def test_bad_observation_closes_binding(self):
        self.page.evaluate.side_effect = [None, False]
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(0, BOTTOM)
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(1, TOP)
        self.assertEqual(self.view.actions, 1)

    def test_refusal_reports_only_a_fixed_reason_and_ends_the_binding(self):
        def denied(evaluations, frame, action):
            with ActiveView(MagicMock(), {'title': 'Demo', 'text': 'Evidence'}) as view:
                view.page.evaluate.side_effect = evaluations
                adapter = SteeredView(view)
                with self.assertRaises(InteractionDenied) as refused:
                    adapter.apply(frame, action)
                self.assertTrue(refused.exception.__suppress_context__)
                ran = view.actions
                with self.assertRaises(InteractionDenied) as later:
                    adapter.apply(ran, TOP)
                self.assertEqual(str(later.exception), 'VIEW_UNAVAILABLE')
                self.assertEqual(view.actions, ran)
                return str(refused.exception), ran

        private = RuntimeError('private page text')
        for evaluations, frame, action, reason, ran in [
                ([], 1, TOP, 'VIEW_UNAVAILABLE', 0),
                ([], 0, {'action': 'submit'}, 'ACTION_DENIED', 0),
                ([False], 0, MARK, 'NOTE_NOT_EMPTY', 0),
                ([private], 0, MARK, 'STEERING_REFUSED', 0),
                ([private], 0, BOTTOM, 'UNCONFIRMED', 1),
                ([None, private], 0, BOTTOM, 'UNCONFIRMED', 1),
                ([None, False], 0, BOTTOM, 'UNCONFIRMED', 1)]:
            with self.subTest(reason=reason, action=action):
                self.assertEqual(denied(evaluations, frame, action), (reason, ran))

    def test_stop_after_admission_is_reported_as_unconfirmed(self):
        self.page.evaluate.side_effect = lambda _: self.adapter.stop()
        with self.assertRaises(InteractionDenied) as refused:
            self.adapter.apply(0, BOTTOM)
        self.assertEqual(str(refused.exception), 'UNCONFIRMED')
        self.assertEqual(self.view.actions, 1)

    def test_interrupt_or_exit_passes_through_and_ends_the_binding(self):
        # Once while the note is checked, once while the finished mark is verified.
        for interrupt in (KeyboardInterrupt, SystemExit):
            for before, ran in [([], 0), ([True], 1)]:
                with self.subTest(interrupt=interrupt.__name__, ran=ran):
                    with ActiveView(MagicMock(), {'title': 'Demo', 'text': 'Evidence'}) as view:
                        adapter = SteeredView(view)
                        view.page.evaluate.side_effect = [*before, interrupt()]
                        with self.assertRaises(interrupt):
                            adapter.apply(0, MARK)
                        self.assertEqual(view.actions, ran)
                        view.page.evaluate.side_effect = None
                        view.page.evaluate.return_value = True
                        with self.assertRaisesRegex(InteractionDenied, '^VIEW_UNAVAILABLE$'):
                            adapter.apply(ran, TOP)
                        self.assertEqual(view.actions, ran)

    def test_eighth_action_is_the_last(self):
        self.page.evaluate.return_value = True
        for i in range(8):
            self.adapter.apply(i, TOP)
        with self.assertRaises(InteractionDenied):
            self.adapter.apply(8, TOP)
        self.assertEqual(self.view.actions, 8)
        self.assertEqual(self.page.evaluate.call_count, 16)
