import { describe, expect, it } from 'vitest';
import { mentionedSlides, slideMentions } from './slideMentions';

const found = (text: string) =>
  slideMentions(text).map(({ from, to, n }) => [text.slice(from, to), n]);

describe('the slides a reply names', () => {
  it('are read in every language of the app', () => {
    for (const [text, link] of [
      ['עברתי על שקף 3.', 'שקף 3'],
      ['הגדלתי את הכותרת בשקף 3', 'בשקף 3'],
      ['The chart on slide 3 is ready', 'slide 3'],
      ['أصبحت الشريحة 3 جاهزة', 'الشريحة 3'],
      ['Folie 3 ist fertig', 'Folie 3'],
      ['La diapositiva 3 está lista', 'diapositiva 3'],
      ['La diapositive 3 est prête', 'diapositive 3'],
      ['स्लाइड 3 तैयार है', 'स्लाइड 3'],
      ['スライド3を作成しました', 'スライド3'],
      ['3枚目のスライドです', '3枚目のスライド'],
      ['슬라이드 3은 준비됨', '슬라이드 3'],
      ['3번 슬라이드', '3번 슬라이드'],
      ['На слайде 3 график', 'слайде 3'],
      ["slayt 3'te", 'slayt 3'],
      ['3. slayt hazır', '3. slayt'],
      ['trang chiếu 3 đã xong', 'trang chiếu 3'],
      ['幻灯片 3 已完成', '幻灯片 3'],
      ['第 3 张幻灯片已完成', '第 3 张幻灯片'],
    ]) {
      expect(found(text!), text).toEqual([[link, 3]]);
    }
  });

  it('are not any number that stands near the word', () => {
    for (const text of [
      'שקפים 1 עד 6 מוכנים',
      'slides 1 to 6',
      'slide 3.5',
      'slide 40%',
      'a slide 3D effect',
      'landslide 3',
      'slide 1920',
      '10 slides',
    ]) {
      expect(found(text), text).toEqual([]);
    }
  });

  it('are kept by id, without a number that has no slide', () => {
    const slides = [{ id: 'a' }, { id: 'b' }];
    expect(mentionedSlides('slide 2, then slide 9', slides)).toEqual({ 2: 'b' });
    expect(mentionedSlides('slide 9', slides)).toEqual({});
    expect(mentionedSlides('all done', slides)).toBeUndefined();
  });
});
