import JSZip from 'jszip';

// Minimal valid 1x1 PNG raster image for EPUB fixture testing
const TINY_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

export async function epubFixture() {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>');
  zip.file('OPS/book.opf', `<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>测试电子书</dc:title><dc:creator>测试作者</dc:creator></metadata><manifest><item id="nav" href="nav.xhtml" properties="nav"/><item id="one" href="one.xhtml"/><item id="two" href="two.xhtml"/><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/><item id="font" href="font.woff" media-type="font/woff"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>`);
  zip.file('OPS/nav.xhtml', '<html xmlns:epub="http://www.idpf.org/2007/ops"><nav epub:type="toc"><ol><li><a href="one.xhtml">第一章</a><ol><li><a href="one.xhtml#middle">中段</a></li></ol></li><li><a href="two.xhtml#end">第二章</a></li></ol></nav></html>');
  zip.file('OPS/one.xhtml', '<html><head><title>第一章</title><link rel="stylesheet" href="style.css"/></head><body><h1>第一章</h1><img src="cover.png"/><script>alert(1)</script><p onclick="alert(1)">开头😀关键词</p>' + Array.from({length: 80}, (_, i) => `<p id="${i === 40 ? 'middle' : 'p'+i}">段落 ${i}：正文与关键词，阅读位置测试。${'文字内容。'.repeat(30)}</p>`).join('') + '<a href="two.xhtml#end">继续第二章</a></body></html>');
  zip.file('OPS/two.xhtml', '<html><head><title>第二章</title></head><body><h1>第二章</h1><p id="end">结束关键词</p><a href="one.xhtml#middle">返回中段</a></body></html>');
  zip.file('OPS/style.css', '@font-face {font-family:test;src:url(font.woff)} p{color:#456} img{background-image:url(cover.png)}');
  zip.file('OPS/cover.png', TINY_PNG_BYTES);
  zip.file('OPS/font.woff', 'test-font-placeholder');
  return zip.generateAsync({type:'uint8array'});
}
