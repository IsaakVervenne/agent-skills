# /// script
# requires-python = ">=3.11"
# dependencies = ["python-pptx==1.0.2", "python-docx==1.1.2"]
# ///
"""Writes the fixtures of test/doc.test.mjs, each with known defects. Needs LibreOffice for the PDF:

    uv run --script make.py && soffice --headless --convert-to pdf note.docx

deck.pptx (16:9, five slides):
  1  a middle dot (U+00B7) in the body
  2  a 6 pt footnote
  3  a text box that runs past the right edge
  4  hidden (show="0")
  5  two text boxes on top of each other
note.docx: an em dash and a narrow no-break space (U+202F). note.pdf is note.docx through LibreOffice.
"""

from pptx import Presentation
from pptx.util import Inches, Pt
from docx import Document
from docx.shared import Pt as DPt


def box(slide, x, y, w, h, text, size):
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = False
    tf.text = text
    for p in tf.paragraphs:
        for r in p.runs:
            r.font.size = Pt(size)
            r.font.name = "Arial"
    return tb


prs = Presentation()
prs.core_properties.author = prs.core_properties.last_modified_by = "shots"
prs.core_properties.title = "Fixture deck"
prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
blank = prs.slide_layouts[6]
s = prs.slides.add_slide(blank)
box(s, 1, 1, 8, 1, "Fixture deck", 32)
box(s, 1, 3, 8, 1, "Phase 1 · Phase 2", 20)
s = prs.slides.add_slide(blank)
box(s, 1, 1, 8, 1, "Normal text", 20)
box(s, 1, 6.5, 4, 0.4, "tiny footnote", 6)
s = prs.slides.add_slide(blank)
box(s, 11.5, 3, 4, 1, "this text runs off the slide", 20)
s = prs.slides.add_slide(blank)
box(s, 1, 1, 8, 1, "Hidden slide", 20)
s._element.set("show", "0")
s = prs.slides.add_slide(blank)
box(s, 1, 2, 6, 1, "Overlap one here", 24)
box(s, 1.3, 2.1, 6, 1, "Overlap two here", 24)
prs.save("deck.pptx")

d = Document()
d.core_properties.author = d.core_properties.last_modified_by = "shots"
d.core_properties.comments = ""
p = d.add_paragraph("A sentence with a dash \u2014 and a narrow\u202fspace.")
for r in p.runs:
    r.font.size = DPt(11)
    r.font.name = "Arial"
d.save("note.docx")
