import assert from 'node:assert/strict';

// Keep a local write pending while the test exercises dismissal and repeat submission.
async function holdBookWrite(page) {
    await page.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('omnireader_v2');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('book_meta', 'readwrite');
            const books = tx.objectStore('book_meta');
            let held = true;
            window.releaseBookWrite = () => { held = false; db.close(); };
            const next = () => {
                if (held) books.count().onsuccess = next;
            };
            next();
            const remove = IDBObjectStore.prototype.delete;
            window.bookRemovals = 0;
            IDBObjectStore.prototype.delete = function (...args) {
                if (this.name === 'book_meta') window.bookRemovals++;
                return remove.apply(this, args);
            };
            resolve();
        };
    }));
}

export async function verifyWorkspaceLayers(page) {
    const id = name => page.getByTestId(name);
    const focused = locator => locator.evaluate(el => el === document.activeElement);
    const containsFocus = locator => locator.evaluate(el => el.contains(document.activeElement));
    const back = async () => assert.ok(await page.evaluate(() =>
        !window.dispatchEvent(new Event('omnireader-back', { cancelable: true })),
    ));
    const esc = () => page.keyboard.press('Escape');
    const modal = id('settings-modal');
    await id('mobile-settings-btn').click();
    await modal.waitFor();
    assert.ok(await focused(id('settings-back-btn')));
    await page.keyboard.press('Shift+Tab');
    assert.ok(await containsFocus(modal));
    await page.keyboard.press('Tab');
    assert.ok(await focused(id('settings-back-btn')));
    await esc();
    await modal.waitFor({ state: 'hidden' });
    assert.ok(await focused(id('mobile-settings-btn')));

    await id('mobile-import-btn').click();
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        id('import-choose-files-btn').click(),
    ]);
    await chooser.setFiles({
        name: 'layers.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Chapter one\nReading text.\n'.repeat(50)),
    });
    const notice = page.getByRole('status').filter({ hasText: /已导入|imported/i }).last();
    await notice.waitFor();
    const nav = await id('mobile-nav-shelf').boundingBox();
    const toast = await notice.boundingBox();
    assert.ok(toast.y + toast.height <= nav.y, 'Import confirmation must leave navigation visible');
    await id('mobile-nav-shelf').click();
    const card = page.locator('[data-testid^="shelf-book-book:"]').first();
    const detail = card.locator('[data-testid^="shelf-detail-book:"]');
    const drawer = id('book-detail-drawer');
    const confirm = id('confirm-dialog');
    await card.click({ button: 'right' });
    await id('book-context-menu').waitFor();
    assert.ok(await focused(id('ctx-action-read')));
    await back();
    await id('book-context-menu').waitFor({ state: 'hidden' });
    assert.ok(await id('shelf-view').isVisible());
    assert.ok(await containsFocus(card));

    for (const close of [esc, back]) {
        await detail.click();
        await id('detail-delete-btn').click();
        await confirm.waitFor();
        assert.ok(await containsFocus(confirm));
        await page.keyboard.press('Shift+Tab');
        assert.ok(await focused(id('confirm-dialog-submit')));
        await close();
        await confirm.waitFor({ state: 'hidden' });
        assert.ok(await drawer.isVisible());
        assert.ok(await focused(id('detail-delete-btn')));
        await close();
        await drawer.waitFor({ state: 'hidden' });
        assert.ok(await focused(detail));
    }

    await page.setViewportSize({ width: 1220, height: 870 });
    await card.locator('button').first().click();
    const readerDrawer = id('reader-drawer');
    await id('reader-btn-search').click();
    await id('reader-search-input').waitFor();
    assert.ok(await focused(id('reader-search-input')));
    await esc();
    await readerDrawer.waitFor({ state: 'hidden' });
    assert.ok(await focused(id('reader-btn-search')));
    await id('reader-add-bookmark-btn').click();
    await id('reader-btn-highlights').click();
    await id('reader-drawer-tab-bookmarks').click();
    const edit = readerDrawer.getByRole('button', { name: /^(编辑|Edit)$/ });
    await edit.click();
    await id('annotation-note-input').waitFor();
    assert.ok(await focused(id('annotation-note-input')));
    await esc();
    await id('annotation-modal').waitFor({ state: 'hidden' });
    assert.ok(await focused(edit));

    // A focused editor can still be behind a sibling drawer. Exercise actual pointer input.
    for (const width of [360, 1220]) {
        await page.setViewportSize({ width, height: width === 360 ? 800 : 870 });
        await edit.click();
        const note = id('annotation-note-input');
        const save = id('annotation-save-btn');
        await note.click();
        assert.match(await id('annotation-modal').getAttribute('aria-label'), /^(编辑书签|Edit Bookmark)$/);
        assert.match(await note.getAttribute('placeholder'), /书签|bookmark/i);
        const remove = id('annotation-delete-btn');
        assert.match(await remove.innerText(), /^(删除书签|Delete Bookmark)$/);
        await remove.click({ trial: true });
        const label = 'Reading on ' + width;
        await note.fill(label);
        await save.click();
        await id('annotation-modal').waitFor({ state: 'hidden' });
        await readerDrawer.getByText(label, { exact: true }).waitFor();
        const saved = await page.evaluate(() => new Promise((resolve, reject) => {
            const req = indexedDB.open('omnireader_v2');
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
                const db = req.result;
                const all = db.transaction('annotations').objectStore('annotations').getAll();
                all.onsuccess = () => resolve(all.result.find(item => item.kind === 'bookmark'));
                all.onerror = () => reject(all.error);
                db.close();
            };
        }));
        assert.equal(saved.note, label);
        assert.equal(saved.color, null, 'Editing a bookmark must preserve its unset color');
        assert.ok(await focused(edit));
        await edit.click();
        assert.equal(await note.inputValue(), label);
        await back();
        await id('annotation-modal').waitFor({ state: 'hidden' });
        assert.ok(await focused(edit));
    }
    await page.keyboard.press('?');
    await id('shortcuts-modal').waitFor();
    await esc();
    await id('shortcuts-modal').waitFor({ state: 'hidden' });
    assert.ok(await readerDrawer.isVisible());
    await esc();
    await readerDrawer.waitFor({ state: 'hidden' });
    await id('reader-exit-btn').click();
    await card.waitFor();

    await card.click({ button: 'right' });
    await id('ctx-action-delete').click();
    await confirm.waitFor();
    await holdBookWrite(page);
    try {
        const submit = id('confirm-dialog-submit');
        await submit.evaluate(button => {
            button.click();
            button.click();
        });
        await page.locator('[data-testid="confirm-dialog"][aria-busy="true"]').waitFor();
        assert.equal(await confirm.locator('button:enabled').count(), 0);
        await back();
        await esc();
        await confirm.click({ position: { x: 2, y: 2 } });
        assert.ok(await confirm.isVisible());
    } finally {
        await page.evaluate(() => window.releaseBookWrite());
    }
    await confirm.waitFor({ state: 'hidden' });
    await card.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.bookRemovals), 1);
    assert.ok(await id('shelf-view').isVisible());
}
